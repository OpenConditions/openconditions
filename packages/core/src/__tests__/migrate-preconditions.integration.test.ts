import {
  createTestDatabase,
  createTestRole,
  type TestDatabase,
  type TestRole,
} from "@openconditions/test-database";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
import { POSTGIS_MISSING, resolveMigrationsFolder, runMigrations } from "../db/migrate.js";

async function mayCreateInDatabase(db: TestDatabase, role: TestRole): Promise<boolean> {
  const [row] = await db.sql<{ allowed: boolean }[]>`
    SELECT has_database_privilege(${role.name}, current_database(), 'CREATE') AS allowed`;
  return row!.allowed;
}

/**
 * What a database migrated by `runMigrations` holds: the schema's owner and the
 * journal, which must be the rows drizzle-orm's own migrator would have
 * written, so a database either of them migrated is recognised by the other.
 */
async function expectMigratedBy(db: TestDatabase, role: TestRole): Promise<void> {
  expect(
    await db.sql`SELECT pg_get_userbyid(nspowner) AS owner FROM pg_namespace
      WHERE nspname = 'conditions'`,
  ).toEqual([{ owner: role.name }]);
  const journal = await db.sql<{ hash: string; created_at: string }[]>`
    SELECT hash, created_at FROM conditions.__drizzle_migrations ORDER BY id`;
  const files = readMigrationFiles({ migrationsFolder: resolveMigrationsFolder() });
  expect(files.length).toBeGreaterThan(0);
  expect(journal.map((row) => [row.hash, Number(row.created_at)])).toEqual(
    files.map((file) => [file.hash, file.folderMillis]),
  );
}

describe("runMigrations preconditions", () => {
  it("stops with the statement to run when PostGIS is not installed", async () => {
    const db = await createTestDatabase({ empty: true });
    try {
      await expect(runMigrations(db.url)).rejects.toThrow(POSTGIS_MISSING);
    } finally {
      await db.close();
    }
  }, 60_000);

  it("migrates as a role that owns the schema and may not create one", async () => {
    const db = await createTestDatabase({ empty: true });
    const role = await createTestRole(db);
    try {
      await db.sql`CREATE EXTENSION postgis`;
      await db.sql.unsafe(`CREATE SCHEMA conditions AUTHORIZATION "${role.name}"`);
      expect(await mayCreateInDatabase(db, role)).toBe(false);

      await expect(runMigrations(role.url)).resolves.toBeUndefined();
      await expectMigratedBy(db, role);
    } finally {
      await db.close();
      await role.drop();
    }
  }, 120_000);

  it("migrates as OpenMapX provisions an extension role that may create its schema", async () => {
    const db = await createTestDatabase({ empty: true });
    const role = await createTestRole(db);
    try {
      // As OpenMapX's PostGIS service prepares the database and the role:
      // PostGIS in `extensions`, usable by everyone, and a role with
      // `create-schema:*` that may create schemas, connects at most 20 times
      // and finds PostGIS through its search path.
      await db.sql`CREATE SCHEMA extensions`;
      await db.sql`GRANT USAGE ON SCHEMA extensions TO PUBLIC`;
      await db.sql`CREATE EXTENSION postgis WITH SCHEMA extensions`;
      const [database] = await db.sql<{ name: string }[]>`SELECT current_database() AS name`;
      await db.sql.unsafe(`GRANT CREATE ON DATABASE "${database!.name}" TO "${role.name}"`);
      await db.sql.unsafe(
        `ALTER ROLE "${role.name}" NOSUPERUSER NOCREATEDB NOCREATEROLE CONNECTION LIMIT 20`,
      );
      await db.sql.unsafe(`ALTER ROLE "${role.name}" SET search_path = conditions, extensions`);
      expect(await mayCreateInDatabase(db, role)).toBe(true);

      await expect(runMigrations(role.url)).resolves.toBeUndefined();
      await expectMigratedBy(db, role);
    } finally {
      await db.close();
      await role.drop();
    }
  }, 120_000);
});
