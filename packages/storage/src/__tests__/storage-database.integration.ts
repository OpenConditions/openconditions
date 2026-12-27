import type { Registry } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll } from "vitest";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";

/** Each suite owns one clone, even if preparing its partitions fails. */
export function useStorageDatabase(
  registry: Registry,
  now: string,
  assign: (db: TestDatabase) => void,
) {
  let db: TestDatabase | undefined;
  beforeAll(async () => {
    db = await createTestDatabase();
    await ensureObservationPartitions(db.sql, {
      classes: retentionClasses(registry),
      now: new Date(now),
    });
    assign(db);
  }, 120_000);
  afterAll(async () => {
    await db?.close();
  }, 30_000);
}
