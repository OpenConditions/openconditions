import {
  createTestDatabase,
  createTestRole,
  type TestDatabase,
  type TestRole,
} from "@openconditions/test-database";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vitest";
import { POSTGIS_MISSING, resolveMigrationsFolder, runMigrations } from "../db/migrate.js";
import { waitForSchemaVersion } from "../db/schema-version.js";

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
  it.each([
    { release: "0.9.0", count: 2 },
    { release: "0.10.0 and 0.11.0", count: 4 },
  ])(
    "upgrades a populated $release journal and applies the new lease and erasure rules once",
    async ({ count }) => {
      const db = await createTestDatabase({ empty: true });
      const sql = db.sql;
      try {
        await sql`CREATE EXTENSION postgis`;
        await sql`CREATE SCHEMA conditions`;
        await sql`CREATE TABLE conditions.__drizzle_migrations (
          id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)`;
        const files = readMigrationFiles({ migrationsFolder: resolveMigrationsFolder() });
        await sql.begin(async (tx) => {
          for (const migration of files.slice(0, count)) {
            for (const statement of migration.sql) await tx.unsafe(statement);
            await tx`INSERT INTO conditions.__drizzle_migrations (hash, created_at)
              VALUES (${migration.hash}, ${migration.folderMillis})`;
          }
        });

        await sql`INSERT INTO conditions.federation_tombstone
          (canonical_id, peer_instance_id, reason, expires_at) VALUES
          (repeat('a', 64), '', 'rights_revoked', now() + interval '30 days'),
          (repeat('a', 64), 'peer', 'rights_revoked', now() + interval '30 days')`;
        await sql`INSERT INTO conditions.federation_subscription
          (id, peer_id, filter, created_at, updated_at, expires_at) VALUES
          ('live', 'one', '{"classes":["feature"]}', now(), now(), now() + interval '1 day'),
          ('expired', 'two', '{"classes":["observation"],"properties":["traffic.speed"]}',
           now() - interval '31 days', now() - interval '31 days', now() - interval '1 day')`;
        // The old trigger captures this reading even though the only matching lease expired.
        await sql`INSERT INTO conditions.observation_latest
          (effective_from, since_at, subject_key, property, source_id, subject_kind, access_mode,
           result_type, template_hash, template, reading)
          VALUES (now(), now(), 'feature:oc:feature:demo:7', 'traffic.speed', 'demo', 'feature',
            'bulk', 'quantity', 'template', '{"domain":"roads","provenance":{"sourceId":"demo"}}',
            '{"id":"oc:observation:demo:7","result":40}')`;
        await sql`INSERT INTO conditions.federation_outbox
          (operation, record_class, record_id, kind, domain, tombstone_reason, revision)
          VALUES ('delete', 'feature', 'oc:feature:demo:8', 'station', 'roads', 'withdrawn', 2)`;
        const outbox = () => sql`SELECT * FROM conditions.federation_outbox ORDER BY seq`;
        const leases = () => sql`SELECT * FROM conditions.federation_subscription ORDER BY id`;
        const before = await outbox();
        expect(before).toHaveLength(2);
        const subscriptions = await leases();

        await sql`INSERT INTO conditions.reporter
          (key_id, pub_jwk, reputation_alpha, reputation_beta, entitlement_expires_at, created_at, last_active_at)
          VALUES ('legacy', '{"kty":"EC","crv":"P-256","x":"abc","y":"def","kid":"label","d":"private"}',
                  4, 3, now(), now(), now())`;
        await sql`INSERT INTO conditions.situation
          (id,record,canonical_id,kind,domain,temporality,source_id,source_record_id,origin,
           access_mode,privacy_class,instance_id,revision,recorded_at,content_hash,fetched_at,
           severity,certainty,planned,validity_status,flagged_at)
          VALUES ('oc:situation:demo:7','{}','demo','incident','roads','live','demo','7','feed',
            'bulk','authoritative','demo',1,now(),'hash',now(),'minor','observed',false,'active',now())`;
        await runMigrations(db.url);
        expect(
          await sql`SELECT id FROM conditions.situation
          WHERE flagged_at IS NOT NULL AND tombstoned_at IS NULL`,
        ).toEqual([{ id: "oc:situation:demo:7" }]);
        expect(
          await sql`SELECT indexdef FROM pg_indexes WHERE schemaname='conditions'
            AND indexname='situation_review_queue_idx'`,
        ).toEqual([
          {
            indexdef: expect.stringContaining(
              "btree (flagged_at, id) WHERE ((flagged_at IS NOT NULL) AND (tombstoned_at IS NULL))",
            ),
          },
        ]);
        expect(
          await sql`SELECT key_id, pub_jwk, reputation_alpha FROM conditions.reporter`,
        ).toEqual([
          {
            key_id: "legacy",
            pub_jwk: { kty: "EC", crv: "P-256", x: "abc", y: "def" },
            reputation_alpha: 4,
          },
        ]);
        await waitForSchemaVersion(sql, { timeoutMs: 1000 });
        expect(await leases()).toEqual(subscriptions);
        expect(await sql`SELECT * FROM conditions.federation_tombstone`).toEqual([]);
        expect(
          await sql`SELECT conditions.federation_wants('feature') AS live,
            conditions.federation_wants('observation') AS expired`,
        ).toEqual([{ live: true, expired: false }]);
        await sql`UPDATE conditions.observation_latest SET reading = reading || '{"result":41}'::jsonb`;
        expect(await outbox()).toEqual(before);
        await sql`UPDATE conditions.federation_subscription SET expires_at = now() + interval '1 day'
          WHERE id = 'expired'`;
        await sql`UPDATE conditions.observation_latest SET reading = reading || '{"result":42}'::jsonb`;
        expect(await outbox()).toEqual([
          ...before,
          expect.objectContaining({ operation: "update", record_id: "oc:observation:demo:7" }),
        ]);

        await sql`INSERT INTO conditions.federation_tombstone
          (record_id_hash, reason, expires_at) VALUES
          (repeat('b', 64), 'rights_revoked', now() + interval '30 days')`;
        await runMigrations(db.url);
        expect(await sql`SELECT record_id_hash FROM conditions.federation_tombstone`).toEqual([
          { record_id_hash: "b".repeat(64) },
        ]);
      } finally {
        await db.close();
      }
    },
    120_000,
  );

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
