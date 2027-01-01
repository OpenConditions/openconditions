import {
  contributionsRoleUrl,
  createTestDatabase,
  federationRoleUrl,
  type TestDatabase,
} from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, expect, it } from "vitest";
import { waitForRecovery } from "../instance-recovery.js";

/** What the services beside the ingest service wait for at their start, under their own logins. */

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
  await db.sql`SELECT conditions.grant_consumer_roles()`;
}, 120_000);
afterAll(async () => {
  await db?.close();
}, 30_000);

it.each([
  ["contributions", contributionsRoleUrl],
  ["federation", federationRoleUrl],
] as const)(
  "has the %s service wait while a restored instance is held, and no other",
  async (_, url) => {
    await db.sql`DELETE FROM conditions.instance_recovery`;
    const service = postgres(url(db), { max: 1, onnotice: () => {} });
    try {
      await waitForRecovery(service, { onWait: () => expect.unreachable() });
      await db.sql`
      INSERT INTO conditions.instance_recovery (export_digest, exported_at, exported_revision)
      VALUES ('an export', now(), 1)`;
      let told = 0;
      let started = false;
      const waiting = waitForRecovery(service, { pollMs: 20, onWait: () => (told += 1) }).then(
        () => {
          started = true;
        },
      );
      await new Promise((done) => setTimeout(done, 200));
      expect([told, started]).toEqual([1, false]);
      await db.sql`UPDATE conditions.instance_recovery SET resumed_at = clock_timestamp()`;
      await waiting;
      expect(told).toBe(1);
    } finally {
      await service.end();
    }
  },
);
