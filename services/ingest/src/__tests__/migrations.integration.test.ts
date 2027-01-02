import { readFile } from "node:fs/promises";
import { runMigrations } from "@openconditions/core/server";
import {
  createTestDatabase,
  createTestRole,
  ensurePostgis,
  type TestDatabase,
} from "@openconditions/test-database";
import { expect, it } from "vitest";

const folder = new URL("../../../../packages/core/drizzle/", import.meta.url);

async function journalLength(): Promise<number> {
  const journal = JSON.parse(await readFile(new URL("meta/_journal.json", folder), "utf8")) as {
    entries: unknown[];
  };
  return journal.entries.length;
}

/** The body a function of the custom migration is written with, between its dollar quotes. */
async function customFunctionBody(name: string): Promise<string> {
  const sql = await readFile(new URL("0001_database_objects.sql", folder), "utf8");
  const body = new RegExp(`FUNCTION "?conditions"?\\.${name}\\([^$]*\\$\\$([\\s\\S]*?)\\$\\$`).exec(
    sql,
  )?.[1];
  if (body === undefined) throw new Error(`no function ${name} in the custom migration`);
  return body;
}

it("serializes bootstrap and migrations on a fresh database", async () => {
  const fresh = await createTestDatabase({ empty: true, pool: { max: 1 } });
  try {
    await ensurePostgis(fresh.url);
    await Promise.all(Array.from({ length: 3 }, () => runMigrations(fresh.url)));
    const entries = await journalLength();
    const [count] =
      await fresh.sql`SELECT count(*)::int AS n, count(DISTINCT created_at)::int AS distinct_n FROM conditions.__drizzle_migrations`;
    expect(count).toEqual({ n: entries, distinct_n: entries });
  } finally {
    await fresh.close();
  }
}, 120_000);

/** The tables of the `conditions` schema, partitions included. */
async function conditionsTables(db: TestDatabase): Promise<string[]> {
  const rows = await db.sql<{ name: string }[]>`
    SELECT relname AS name FROM pg_class
    WHERE relnamespace = 'conditions'::regnamespace AND relkind IN ('r', 'p') ORDER BY 1`;
  return rows.map((r) => r.name);
}

it("migrates as a role that owns only conditions, and keeps the history there", async () => {
  const db = await createTestDatabase({ empty: true });
  const ingest = await createTestRole(db);
  try {
    // As OpenMapX's database comes: PostGIS created by the superuser, and
    // another Drizzle project's history schema this role has no access to.
    await db.sql`CREATE EXTENSION postgis`;
    await db.sql`CREATE SCHEMA drizzle`;
    const [database] = await db.sql<{ name: string }[]>`SELECT current_database() AS name`;
    await db.sql.unsafe(`GRANT CREATE ON DATABASE "${database!.name}" TO "${ingest.name}"`);

    await runMigrations(ingest.url);

    expect(
      await db.sql`SELECT nspname AS schema, pg_get_userbyid(nspowner) AS owner FROM pg_namespace
        WHERE nspname IN ('conditions', 'drizzle') ORDER BY 1`,
    ).toEqual([
      { schema: "conditions", owner: ingest.name },
      { schema: "drizzle", owner: "oc" },
    ]);
    expect(
      await db.sql`SELECT count(*)::int AS n FROM pg_class
      WHERE relnamespace = 'drizzle'::regnamespace`,
    ).toEqual([{ n: 0 }]);
    expect(
      await db.sql`SELECT count(*)::int AS n FROM pg_class
      WHERE relnamespace = 'conditions'::regnamespace
        AND relowner <> (SELECT oid FROM pg_roles WHERE rolname = ${ingest.name})`,
    ).toEqual([{ n: 0 }]);
    expect(await db.sql`SELECT count(*)::int AS n FROM conditions.__drizzle_migrations`).toEqual([
      { n: await journalLength() },
    ]);
  } finally {
    await db.close();
    await ingest.drop();
  }
}, 120_000);

it("migrating after the conditions schema was dropped recreates every table", async () => {
  const db = await createTestDatabase();
  try {
    const before = await conditionsTables(db);
    expect(before).toContain("__drizzle_migrations");
    await db.sql`DROP SCHEMA conditions CASCADE`;
    await runMigrations(db.url);
    expect(await conditionsTables(db)).toEqual(before);
    expect(await db.sql`SELECT count(*)::int AS n FROM conditions.__drizzle_migrations`).toEqual([
      { n: await journalLength() },
    ]);
  } finally {
    await db.close();
  }
}, 120_000);

it("after a fresh migrate, segment_flow, the helper functions and the reporter strip exist", async () => {
  const db = await createTestDatabase();
  try {
    const functions = await db.sql<{ name: string }[]>`
      SELECT p.proname AS name FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'conditions' ORDER BY 1`;
    expect(functions.map((f) => f.name)).toEqual([
      "accepted_after_restore",
      "accepted_since",
      "after_restore",
      "discard_forbidden_events",
      "federation_is_own",
      "federation_may_carry",
      "federation_situation_snapshot",
      "federation_was_shared",
      "flow_credit",
      "flow_credit_licensing",
      "flow_credit_union",
      "flow_field_sources",
      "flow_known_fields",
      "flow_native_field_sources",
      "flow_osm_credit",
      "flow_permission_union",
      "flow_public_licenses",
      "flow_receipt_permissions",
      "flow_source_credit",
      "grant_consumer_roles",
      "has_heavy_volume",
      "instance_identity_place",
      "instance_is_held",
      "iso_instant",
      "observation_fusion_provenance",
      "observation_record",
      "peer_event_gaps",
      "peer_event_gone",
      "peer_events",
      "peer_features",
      "peer_grants_in_force",
      "peer_offers",
      "peer_reading_erased",
      "peer_readings",
      "peer_record_erased",
      "peer_records",
      "peer_refers_erased",
      "peer_shown",
      "peer_situations",
      "peer_source_allows",
      "peer_unrelated",
      "raw_forbidden",
      "raw_sources",
      "reconsider_received",
      "reporter_strip_key",
      "request_raw_purges",
      "reset_received",
      "segment_flow",
      "segment_speeds_current",
      "settle_authority",
      "source_is_own",
      "source_is_received",
      "this_database",
      "trusted_now",
    ]);
    // OpenMapX renders traffic tiles through this signature.
    const [tile] = await db.sql<{ body: string }[]>`
      SELECT pg_get_functiondef('conditions.segment_flow(integer,integer,integer,json)'::regprocedure) AS body`;
    expect(tile!.body).toContain(await customFunctionBody("segment_flow"));
    // Changes are journalled by the writers alone.
    expect(await db.sql`SELECT 1 FROM pg_trigger WHERE tgname = 'federation_capture'`).toEqual([]);
    const strip = await db.sql<{ relation: string; fn: string }[]>`
      SELECT tgrelid::regclass::text AS relation, tgfoid::regproc::text AS fn FROM pg_trigger
      WHERE tgname = 'reporter_strip_key'`;
    expect(strip).toEqual([
      { relation: "conditions.reporter", fn: "conditions.reporter_strip_key" },
    ]);
    const [observation] = await db.sql<{ kind: string; strategy: string }[]>`
      SELECT c.relkind AS kind, p.partstrat AS strategy FROM pg_class c
      JOIN pg_partitioned_table p ON p.partrelid = c.oid
      WHERE c.oid = 'conditions.observation'::regclass`;
    expect(observation).toEqual({ kind: "p", strategy: "l" });
    expect(
      await db.sql`SELECT conname FROM pg_constraint
        WHERE conrelid = 'conditions.importer_checkpoint'::regclass AND contype = 'c'`,
    ).toEqual([{ conname: "importer_checkpoint_positive_check" }]);
    expect(await db.sql`SELECT count(*)::int AS n FROM conditions.federation_journal`).toEqual([
      { n: 1 },
    ]);
  } finally {
    await db.close();
  }
});

it("observation_latest keeps its storage parameters", async () => {
  const db = await createTestDatabase();
  try {
    const [table] = await db.sql<{ options: string[] }[]>`
      SELECT reloptions AS options FROM pg_class WHERE oid = 'conditions.observation_latest'::regclass`;
    expect([...table!.options].sort()).toEqual([
      "autovacuum_analyze_scale_factor=2",
      "autovacuum_vacuum_scale_factor=0.5",
      "fillfactor=50",
      "toast_tuple_target=1200",
    ]);
    const columns = await db.sql<{ name: string; storage: string }[]>`
      SELECT attname AS name, attstorage AS storage FROM pg_attribute
      WHERE attrelid = 'conditions.observation_latest'::regclass AND attname IN ('template', 'reading')
      ORDER BY 1`;
    expect(columns).toEqual([
      { name: "reading", storage: "m" },
      { name: "template", storage: "e" },
    ]);
  } finally {
    await db.close();
  }
});

it("a second migrate leaves a later deployed function in place", async () => {
  const db = await createTestDatabase();
  try {
    await db.sql`CREATE OR REPLACE FUNCTION conditions.segment_flow(z integer, x integer, y integer, query_params json)
      RETURNS bytea LANGUAGE sql STABLE STRICT AS 'SELECT decode(''cafe'', ''hex'')'`;
    await runMigrations(db.url);
    const [after] = await db.sql<{ value: string }[]>`
      SELECT encode(conditions.segment_flow(0, 0, 0, '{}'::json), 'hex') AS value`;
    expect(after!.value).toBe("cafe");
  } finally {
    await db.close();
  }
});
