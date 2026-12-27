import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll } from "vitest";

/** Register a separate database clone for the calling integration suite. */
export function useTestSql(setSql: (sql: postgres.Sql) => void, pool?: { max: number }) {
  let db: TestDatabase | undefined;
  beforeAll(
    async () => {
      db = await createTestDatabase({ pool });
      setSql(db.sql);
    },
    pool ? undefined : 120_000,
  );
  afterAll(async () => {
    await db?.close();
  }, 30_000);
}
