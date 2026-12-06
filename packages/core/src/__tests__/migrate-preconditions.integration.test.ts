import { createTestDatabase, createTestRole } from "@openconditions/test-database";
import { describe, expect, it } from "vitest";
import { POSTGIS_MISSING, runMigrations } from "../db/migrate.js";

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
      const [database] = await db.sql<{ name: string }[]>`SELECT current_database() AS name`;
      await db.sql.unsafe(`REVOKE CREATE ON DATABASE "${database!.name}" FROM PUBLIC`);
      await db.sql.unsafe(`CREATE SCHEMA conditions AUTHORIZATION "${role.name}"`);
      await expect(runMigrations(role.url)).resolves.toBeUndefined();
    } finally {
      await db.close();
      await role.drop();
    }
  }, 120_000);
});
