import { createTestDatabase, createTestRole } from "@openconditions/test-database";
import { readMigrationFiles } from "drizzle-orm/migrator";
import postgres from "postgres";
import { expect, it, vi } from "vitest";
import { resolveMigrationsFolder, runMigrations } from "../db/migrate.js";

vi.mock("drizzle-orm/migrator", async (original) => {
  const actual = await original<typeof import("drizzle-orm/migrator")>();
  return { ...actual, readMigrationFiles: vi.fn(actual.readMigrationFiles) };
});

it("requires a stopped upgrade even for an idle reader, and rolls back authorization with failed DDL", async () => {
  const db = await createTestDatabase();
  const role = await createTestRole(db);
  const login = await createTestRole(db);
  const reader = postgres(login.url);
  const files = readMigrationFiles({ migrationsFolder: resolveMigrationsFolder() });
  const last = files.at(-1)!;
  // A future, supported append to the current baseline. Never ship this entry.
  const next = {
    ...last,
    folderMillis: last.folderMillis + 1,
    hash: "fixture",
    sql: ["CREATE TABLE conditions.fixture (id int)", "SELECT 1 / 0"],
  };
  vi.mocked(readMigrationFiles).mockReturnValue([...files, next]);
  const authorize = vi.fn(async (tx: postgres.TransactionSql) => {
    await tx`CREATE TABLE conditions.fixture_authorization (id int)`;
  });
  const inspect = postgres(db.url);
  try {
    await db.sql`GRANT USAGE ON SCHEMA conditions TO ${db.sql(role.name)}`;
    // pg_stat_activity reports the login even after it takes up a service role.
    await db.sql`GRANT ${db.sql(role.name)} TO ${db.sql(login.name)} WITH INHERIT FALSE, SET TRUE`;
    await reader`SET ROLE ${reader(role.name)}`;
    await db.sql.end();
    await expect(runMigrations(db.url)).rejects.toThrow(/setup migrate/);
    await expect(runMigrations(db.url, authorize)).rejects.toThrow(/drain/);
    expect(authorize).not.toHaveBeenCalled();
    await reader.end();
    await expect(runMigrations(db.url, authorize)).rejects.toThrow(/division by zero/);
    next.sql.pop();
    await runMigrations(db.url, authorize);
    expect(authorize).toHaveBeenCalledTimes(2);
    expect(
      await inspect`SELECT hash FROM conditions.__drizzle_migrations ORDER BY id DESC LIMIT 1`,
    ).toEqual([{ hash: "fixture" }]);
    expect(await inspect`SELECT * FROM conditions.fixture`).toHaveLength(0);
  } finally {
    vi.mocked(readMigrationFiles).mockReset();
    await inspect.end();
    await reader.end();
    await db.close();
    await login.drop();
    await role.drop();
  }
}, 60_000);

it("does not adopt an unknown or missing migration history as a new installation", async () => {
  const db = await createTestDatabase();
  try {
    await db.sql`UPDATE conditions.__drizzle_migrations SET hash = 'other' WHERE id = 1`;
    await expect(runMigrations(db.url)).rejects.toThrow(/unsupported migration history/);
    await db.sql`DROP TABLE conditions.__drizzle_migrations`;
    await expect(runMigrations(db.url)).rejects.toThrow(/nonempty/);
    expect(await db.sql`SELECT to_regclass('conditions.__drizzle_migrations') AS journal`).toEqual([
      { journal: null },
    ]);
  } finally {
    await db.close();
  }
});
