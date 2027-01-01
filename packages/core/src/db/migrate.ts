import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";

/** Where the applied migrations are recorded: `conditions.__drizzle_migrations`. */
export const MIGRATIONS_SCHEMA = "conditions";
export const MIGRATIONS_TABLE = "__drizzle_migrations";

/** Maximum connections opened by `runMigrations` (one session holds the advisory lock). */
export const MIGRATION_POOL_MAX = 1;

export const POSTGIS_MISSING =
  "PostGIS is not installed in this database: a superuser must run CREATE EXTENSION postgis before the ingest service starts";

/**
 * Resolves the drizzle-kit migrations folder relative to the running module,
 * tolerating both layouts this code runs in:
 *  - as the published/workspace package: `dist/index.js` → `../drizzle` sibling
 *    (shipped via package `files`);
 *  - inlined into a service bundle: the service's build copies `drizzle/` next
 *    to its entry, so `./drizzle` resolves there;
 *  - from source, as this package's own tests load `src/db/migrate.ts`:
 *    `../../drizzle`.
 */
export function resolveMigrationsFolder(): string {
  const candidates = ["../drizzle", "./drizzle", "../../drizzle"].map((rel) =>
    fileURLToPath(new URL(rel, import.meta.url)),
  );
  const found = candidates.find(existsSync);
  if (!found) {
    throw new Error(`drizzle migrations folder not found (looked in: ${candidates.join(", ")})`);
  }
  return found;
}

type Session = postgres.Sql | postgres.TransactionSql;
const migrations = () => readMigrationFiles({ migrationsFolder: resolveMigrationsFolder() });

/** An upgrade can only append to the intact baseline this host knows. */
async function history(sql: Session, files: ReturnType<typeof migrations>) {
  const [present] =
    await sql`SELECT to_regclass('conditions.__drizzle_migrations') IS NOT NULL AS found`;
  if (!present?.found) return 0;
  const rows = await sql<{ hash: string; created_at: string }[]>`
    SELECT hash, created_at FROM conditions.__drizzle_migrations ORDER BY id`;
  if (
    rows.some(({ hash, created_at }, i) => {
      const file = files[i];
      return !file || file.hash !== hash || file.folderMillis !== Number(created_at);
    }) ||
    rows.length === 1
  ) {
    // 0000_baseline and 0001_database_objects are installed together.
    return undefined;
  }
  return rows.length;
}

/** Ingest roles must run exactly the schema they were built for, even on promotion. */
export async function currentIngestSchema(sql: postgres.Sql): Promise<boolean> {
  const files = migrations();
  return (await history(sql, files)) === files.length;
}

/** Ignore unrelated applications sharing the database. Idle pools still count. */
async function requireDrain(tx: postgres.TransactionSql) {
  await tx`SELECT pg_stat_clear_snapshot()`;
  const [busy] = await tx`
    SELECT 1 FROM pg_stat_activity a
     WHERE datname = current_database() AND pid <> pg_backend_pid()
       AND usesysid IS NOT NULL AND EXISTS (
         SELECT 1 FROM pg_roles r
          WHERE pg_has_role(a.usesysid, r.oid, 'SET')
            AND has_schema_privilege(r.oid, 'conditions', 'USAGE')
       )
    UNION ALL SELECT 1 FROM pg_prepared_xacts WHERE database = current_database()
    LIMIT 1`;
  if (busy) throw new Error("stop and drain all clients of conditions before migrating");
}

/** Bar a reconnect from using any of the old tables between verification and commit. */
async function excludeClients(tx: postgres.TransactionSql) {
  await requireDrain(tx);
  const tables = await tx<{ name: string }[]>`
    SELECT relname AS name FROM pg_class WHERE relnamespace = 'conditions'::regnamespace
      AND relkind IN ('r','p') AND NOT relispartition ORDER BY relname`;
  for (const { name } of tables) {
    await tx`LOCK TABLE conditions.${tx(name)} IN ACCESS EXCLUSIVE MODE NOWAIT`;
  }
  await requireDrain(tx);
}

/**
 * The primary may bootstrap a blank schema, including one pre-created by the
 * platform, or refresh grants on an exact match. An existing installation
 * requires explicit stopped authorization for any DDL. Verification and its
 * receipt share the migration transaction and the lock with the journal.
 */
export async function runMigrations(
  connectionString: string,
  authorizeStopped?: (tx: postgres.TransactionSql, pending: number) => Promise<void>,
): Promise<void> {
  const files = migrations();
  const client = postgres(connectionString, {
    max: MIGRATION_POOL_MAX,
    connection: { statement_timeout: 0, lock_timeout: 10_000 },
  });
  try {
    await client.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('openconditions'), hashtext('migrations'))`;
      const [postgis] = await tx`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`;
      if (!postgis) throw new Error(POSTGIS_MISSING);
      const applied = await history(tx, files);
      if (applied === undefined)
        throw new Error(
          "unsupported migration history in conditions: another release made this database, and this one cannot upgrade it. Keep the database and set the instance up in an empty one",
        );
      if (applied === 0) {
        if (authorizeStopped) throw new Error("no installed schema to migrate");
        const [occupied] = await tx`
          SELECT 1 FROM pg_class WHERE relnamespace = to_regnamespace('conditions')
           AND relkind IN ('r','p','v','m','f') AND relname <> '__drizzle_migrations'
          UNION ALL SELECT 1 FROM pg_proc WHERE pronamespace = to_regnamespace('conditions')
          LIMIT 1`;
        if (occupied)
          throw new Error(
            "cannot initialize a nonempty conditions schema without migration history",
          );
        const [schema] = await tx`SELECT to_regnamespace('conditions') IS NOT NULL AS found`;
        // CREATE SCHEMA IF NOT EXISTS still needs CREATE on the database.
        if (!schema?.found) await tx`CREATE SCHEMA conditions`;
        await tx`
          CREATE TABLE IF NOT EXISTS conditions.__drizzle_migrations (
            id serial PRIMARY KEY, hash text NOT NULL, created_at bigint
          )`;
      } else if (authorizeStopped) {
        await excludeClients(tx);
        await authorizeStopped(tx, files.length - applied);
      } else if (applied !== files.length) {
        throw new Error(
          "pending migrations: stop and drain all clients, then run instance setup migrate",
        );
      }
      for (const migration of files.slice(applied)) {
        for (const stmt of migration.sql) await tx.unsafe(stmt);
        await tx`
          INSERT INTO conditions.__drizzle_migrations (hash, created_at)
          VALUES (${migration.hash}, ${migration.folderMillis})`;
      }
      // Serialize grants too. Concurrent starters can otherwise race on
      // the same catalog tuples after both have verified the journal.
      await grantConsumerRoles(tx);
      if (authorizeStopped) await requireDrain(tx);
    });
  } finally {
    await client.end();
  }
}

/**
 * Runs `conditions.grant_consumer_roles()`, which grants each consumer role
 * that exists exactly what it uses; re-granting changes nothing. A grant
 * rewrites catalog rows another session of the same role (another ingest
 * process maintaining partitions) may be updating at that moment, which
 * PostgreSQL refuses with "tuple concurrently updated"; that is tried once
 * more.
 */
export async function grantConsumerRoles(client: Session): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      // A failed statement aborts its transaction. Retry only the grant,
      // never the preceding migration or the operator decision.
      const grant = async (sql: Session) => {
        await sql`SELECT conditions.grant_consumer_roles()`;
      };
      if ("savepoint" in client) await client.savepoint(grant);
      else await grant(client);
      return;
    } catch (error) {
      if (attempt > 1 || !isConcurrentCatalogUpdate(error)) throw error;
    }
  }
}

function isConcurrentCatalogUpdate(error: unknown): boolean {
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (
    code === "40001" ||
    (code === "XX000" &&
      typeof message === "string" &&
      message.includes("tuple concurrently updated"))
  );
}
