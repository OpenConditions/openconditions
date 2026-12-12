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

/**
 * Applies all pending migrations in `packages/core/drizzle/` (a baseline
 * drizzle-kit generates from the schema code, and a custom file with what it
 * cannot express; see docs/database-migrations.md) to the database. Applied
 * migrations are tracked in `conditions.__drizzle_migrations`, inside the
 * schema they describe: the history stays apart from another Drizzle
 * project's in a shared database (OpenMapX keeps its own in `drizzle`), the
 * role that owns `conditions` needs no other schema, and dropping `conditions`
 * drops its history with it. Idempotent. Only the ingest service's processes
 * (the primary and, when enabled, the heavy-feeds process) run it at boot;
 * the other services wait for its result with `waitForSchemaVersion`.
 *
 * Takes a connection string (not a client) and opens its own short-lived
 * `max: 1` connection so migration timeouts (`statement_timeout = 0`,
 * `lock_timeout = 0`) and the session advisory lock stay isolated from the
 * application's shared pool.
 *
 * PostGIS must already be installed in the database (under OpenMapX, the
 * platform provides it in the `extensions` schema on the role's search path;
 * standalone, a superuser runs `CREATE EXTENSION postgis` first). The
 * `conditions` schema is created only when it is missing, and migrations are
 * applied without issuing `CREATE SCHEMA IF NOT EXISTS`, so a role that owns a
 * pre-created `conditions` schema needs no `CREATE` privilege on the database.
 *
 * After the migrations it grants the roles of OpenMapX's traffic tile, contributions
 * and federation what they use ({@link grantConsumerRoles}), so a role
 * created after the first migrate gets its grants at the next start.
 */
export async function runMigrations(connectionString: string): Promise<void> {
  const migrationsFolder = resolveMigrationsFolder();
  // A migration may rewrite a large table, and waits for the locks it needs
  // however long: no timeout the database or role sets applies to it.
  const client = postgres(connectionString, {
    max: MIGRATION_POOL_MAX,
    connection: { statement_timeout: 0, lock_timeout: 0 },
  });
  let locked = false;
  try {
    // One session owns all bootstrap DDL and the migration-history read. Each
    // service has its own process; max:1 pins this lock to this migration session.
    await client`SELECT pg_advisory_lock(hashtext('openconditions'), hashtext('migrations'))`;
    locked = true;
    const [postgis] = await client`SELECT 1 FROM pg_extension WHERE extname = 'postgis'`;
    if (!postgis) throw new Error(POSTGIS_MISSING);
    const [schemaRow] = await client<{ exists: boolean }[]>`
      SELECT to_regnamespace('conditions') IS NOT NULL AS exists
    `;
    if (!schemaRow?.exists) await client`CREATE SCHEMA conditions`;
    // Apply Drizzle's migration files directly rather than through
    // drizzle-orm's PgDialect.migrate(), which unconditionally runs
    // `CREATE SCHEMA IF NOT EXISTS` and therefore requires CREATE on the
    // database even when the role already owns `conditions`. What follows
    // mirrors PgDialect.migrate() of drizzle-orm 0.45 (journal table DDL, the
    // last-row read, one transaction, `[hash, folderMillis]` rows), so a
    // database it migrated is recognised; a drizzle-orm upgrade that changes
    // the journal must change this too.
    await client`
      CREATE TABLE IF NOT EXISTS ${client(MIGRATIONS_SCHEMA)}.${client(MIGRATIONS_TABLE)} (
        id SERIAL PRIMARY KEY,
        hash text NOT NULL,
        created_at bigint
      )
    `;
    const [lastMigration] = await client<{ id: number; hash: string; created_at: string }[]>`
      SELECT id, hash, created_at
      FROM ${client(MIGRATIONS_SCHEMA)}.${client(MIGRATIONS_TABLE)}
      ORDER BY created_at DESC
      LIMIT 1
    `;
    const migrations = readMigrationFiles({ migrationsFolder });
    await client.begin(async (tx) => {
      for (const migration of migrations) {
        if (!lastMigration || Number(lastMigration.created_at) < migration.folderMillis) {
          for (const stmt of migration.sql) {
            await tx.unsafe(stmt);
          }
          await tx`
            INSERT INTO ${tx(MIGRATIONS_SCHEMA)}.${tx(MIGRATIONS_TABLE)} ("hash", "created_at")
            VALUES (${migration.hash}, ${migration.folderMillis})
          `;
        }
      }
    });
    // The grants run after the migration has committed, in a statement of
    // their own. Once an incremental migration adds a table a consumer uses,
    // a consumer that starts in between can see the new version, pass its
    // schema wait and get "permission denied" on the new table until this
    // call lands a moment later. That is acceptable: the window lasts one
    // function call under the migration lock, and a refused query fails one
    // request, one sweep run or one start (which the restart policy repeats)
    // rather than writing anything wrong; the next attempt succeeds. A
    // migration that must close it re-creates conditions.grant_consumer_roles()
    // with the new table and calls it in the same file, which the custom
    // migration's statement-kind test must then allow.
    await grantConsumerRoles(client);
  } finally {
    try {
      if (locked) {
        await client`SELECT pg_advisory_unlock(hashtext('openconditions'), hashtext('migrations'))`;
      }
    } finally {
      await client.end();
    }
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
export async function grantConsumerRoles(client: postgres.Sql): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      await client`SELECT conditions.grant_consumer_roles()`;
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
