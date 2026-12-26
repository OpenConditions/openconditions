import { assertStoredCodesRegistered, storedRegistryCodes } from "@openconditions/core/server";
import { PRIVACY_CLASSES, RegistryCoverageError } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * The kernel-closed CHECKs follow the model constants, and the boot check
 * fails a service whose database holds a code the production registry does
 * not register (domain-contributed columns carry no CHECK).
 */
let db: TestDatabase;
let sql: postgres.Sql;

beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 3 } });
  sql = db.sql;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

async function insertSource(id: string, format: string) {
  await sql`
    INSERT INTO conditions.source (id, domain, format, product, access_mode, tier, country,
      operator, license, attribution, cadence_sec, freshness_window_sec)
    VALUES (${id}, 'roads', ${format}, 'events', 'bulk', 'authoritative', 'NL', 'ndw',
      'CC0-1.0', 'NDW', 60, 300)`;
}

describe("kernel-closed CHECK constraints", () => {
  it("accept every value of the model's closed vocabularies", async () => {
    for (const [i, privacyClass] of PRIVACY_CLASSES.entries()) {
      await insertRecord("feature", `oc:feature:nl-ndw-flow:chk${i}`, "measurement_site", {
        privacyClass,
      });
    }
    await expect(
      insertRecord("feature", "oc:feature:nl-ndw-flow:bad", "measurement_site", {
        privacyClass: "bogus",
      }),
    ).rejects.toThrow(/feature_privacy_class_check/);
    await sql`DELETE FROM conditions.feature`;
  }, 60_000);
});

describe("boot coverage check", () => {
  it("passes when every loaded source's format is registered", async () => {
    await insertSource("nl-ndw-events", "datex2");
    await insertSource("be-miv-flow", "miv");
    expect(await storedRegistryCodes(sql)).toEqual({
      sourceFormats: ["datex2", "miv"],
      kinds: [],
      properties: [],
    });
    await expect(assertStoredCodesRegistered(sql, productionRegistry())).resolves.toBeUndefined();
  }, 30_000);

  it("fails when the database holds a format the registry does not register", async () => {
    await insertSource("xx-old", "retired-format");
    const error = await assertStoredCodesRegistered(sql, productionRegistry()).catch((e) => e);
    expect(error).toBeInstanceOf(RegistryCoverageError);
    expect((error as RegistryCoverageError).gaps).toEqual(['source_format "retired-format"']);
    await sql`DELETE FROM conditions.source`;
  }, 30_000);

  it("ignores the format of a source no longer loaded", async () => {
    await insertSource("nl-ndw-events", "datex2");
    await insertSource("xx-retired", "retired-format");
    await sql`UPDATE conditions.source SET active = false WHERE id = 'xx-retired'`;
    expect((await storedRegistryCodes(sql)).sourceFormats).toEqual(["datex2"]);
    await expect(assertStoredCodesRegistered(sql, productionRegistry())).resolves.toBeUndefined();
    await sql`DELETE FROM conditions.source`;
  }, 30_000);

  it("lets a service that reads no feed boot before ingest has synced a retired format", async () => {
    await insertSource("xx-old", "retired-format");
    await expect(
      assertStoredCodesRegistered(sql, productionRegistry(), { sourceFormats: false }),
    ).resolves.toBeUndefined();
    await insertRecord("situation", "oc:situation:nl-ndw-events:s3", "volcano");
    const error = await assertStoredCodesRegistered(sql, productionRegistry(), {
      sourceFormats: false,
    }).catch((e) => e);
    expect((error as RegistryCoverageError).gaps).toEqual(['situation kind "volcano"']);
    await sql`DELETE FROM conditions.situation`;
    await sql`DELETE FROM conditions.source`;
  }, 30_000);

  it("reads the kinds of the class tables and the formats of the loaded sources", async () => {
    await insertRecord("situation", "oc:situation:nl-ndw-events:s1", "incident");
    await insertRecord("feature", "oc:feature:nl-ndw-flow:f1", "measurement_site");
    await insertSource("nl-ndw-events", "datex2");
    expect(await storedRegistryCodes(sql)).toEqual({
      sourceFormats: ["datex2"],
      kinds: [
        { class: "feature", code: "measurement_site" },
        { class: "situation", code: "incident" },
      ],
      properties: [],
    });
    await expect(assertStoredCodesRegistered(sql, productionRegistry())).resolves.toBeUndefined();
  }, 30_000);

  it("fails when a class table holds a kind the registry does not register", async () => {
    await insertRecord("situation", "oc:situation:nl-ndw-events:s2", "volcano");
    const error = await assertStoredCodesRegistered(sql, productionRegistry()).catch((e) => e);
    expect((error as RegistryCoverageError).gaps).toEqual(['situation kind "volcano"']);
    await sql`DELETE FROM conditions.situation`;
    await sql`DELETE FROM conditions.feature`;
    await sql`DELETE FROM conditions.source`;
  }, 30_000);

  it("fails when a series holds a property the registry does not register", async () => {
    await sql`
      INSERT INTO conditions.observation_latest (subject_key, property, source_id, subject_kind,
        reading, template, template_hash, access_mode, result_type, effective_from, since_at)
      VALUES ('location:x', 'air.pm10', 'de-uba', 'location', '{}'::jsonb, '{}'::jsonb, '', 'bulk',
        'quantity', now(), now())`;
    const error = await assertStoredCodesRegistered(sql, productionRegistry()).catch((e) => e);
    expect((error as RegistryCoverageError).gaps).toEqual(['property "air.pm10"']);
    await sql`DELETE FROM conditions.observation_latest`;
  }, 30_000);

  it("matches the ordered full scans while batching distinct codes and skipping duplicate runs", async () => {
    expect(await storedRegistryCodes(sql)).toEqual({
      sourceFormats: [],
      kinds: [],
      properties: [],
    });
    await insertSource("one", "shared");
    await insertSource("two", "shared");
    const unusual = 'z,"NULL"\\{ü}\n';
    await insertSource("three", unusual);
    await insertRecord("feature", "f", "shared");
    await insertRecord("feature", "g", "shared");
    await insertRecord("feature", "h", "fuel_station");
    await insertRecord("situation", "s", "shared");
    await insertRecord("situation", "t", "volcano");
    await sql`UPDATE conditions.situation SET tombstone_reason = 'rights_revoked',
      tombstoned_at = now() WHERE id = 't'`;
    await sql`
      INSERT INTO conditions.feature_component (feature_id, key, kind, details, content_hash)
      VALUES ('f', 'a', 'shared', '{}', 'h'), ('f', 'b', 'shared', '{}', 'h'),
             ('g', 'c', '', '{}', 'h'), ('g', 'd', ${unusual}, '{}', 'h')`;
    await sql`
      INSERT INTO conditions.offer (id, record, canonical_id, kind, domain, temporality,
        source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
        recorded_at, content_hash, fetched_at, subject_class, subject_id, currency)
      SELECT id, record, canonical_id, CASE WHEN id = 'h' THEN 'tariff' ELSE kind END,
             domain, temporality, source_id, source_record_id,
             origin, access_mode, privacy_class, instance_id, revision, recorded_at, content_hash,
             fetched_at, 'feature', id, 'EUR'
        FROM conditions.feature`;
    // Triples cross batch boundaries. One long duplicate run interrupts the short ones.
    await sql`
      INSERT INTO conditions.observation_latest (subject_key, property, source_id, subject_kind,
        reading, template, template_hash, access_mode, result_type, effective_from, since_at)
      SELECT n::text, CASE WHEN n > 3075 THEN 'unknown.5' ELSE 'unknown.' || (n % 1025) END,
             'one', 'location', '{}', '{}', '', 'on_demand',
             'quantity', now(), now()
        FROM generate_series(1, 4096) AS n`;
    await sql`ANALYZE conditions.observation_latest`;

    const kinds = await sql`
      SELECT 'situation' AS class, kind AS code FROM conditions.situation
      UNION SELECT 'feature', kind FROM conditions.feature
      UNION SELECT 'component', kind FROM conditions.feature_component
      UNION SELECT 'offer', kind FROM conditions.offer
      ORDER BY class, code`;
    const properties = await sql`
      SELECT DISTINCT property FROM conditions.observation_latest ORDER BY property`;
    // A fresh connection isolates the scan counts from the fixture and reference queries.
    let statements = 0;
    let resultRows = 0;
    const connection = postgres(db.url, {
      max: 1,
      debug: () => {
        statements++;
      },
      transform: {
        row(row) {
          resultRows++;
          return row;
        },
      },
    });
    try {
      await connection`BEGIN`;
      statements = 0;
      resultRows = 0;
      expect(await storedRegistryCodes(connection)).toEqual({
        sourceFormats: ["shared", unusual],
        kinds: [...kinds],
        properties: properties.map((row) => row.property),
      });
      expect(statements).toBe(1);
      expect(resultRows).toBeGreaterThan(0);
      expect(resultRows).toBeLessThan(properties.length / 2);
      const [stats] = await connection<{ scans: number; rows: number }[]>`
        SELECT (seq_scan + idx_scan)::int AS scans, (seq_tup_read + idx_tup_fetch)::int AS rows
        FROM pg_stat_xact_user_tables
        WHERE relid = 'conditions.observation_latest'::regclass`;
      expect(stats?.scans).toBeGreaterThan(0);
      expect(stats?.scans).toBeLessThan(properties.length / 2);
      expect(stats?.rows).toBeLessThan(4096);
      await connection`ROLLBACK`;
    } finally {
      await connection.end();
    }
    await sql`DELETE FROM conditions.offer`;
    await sql`DELETE FROM conditions.situation`;
    await sql`DELETE FROM conditions.feature`;
    await sql`DELETE FROM conditions.observation_latest`;
    await sql`DELETE FROM conditions.source`;
  });
});

/** A class-table row with only its required columns; the record body is irrelevant here. */
async function insertRecord(
  table: "situation" | "feature",
  id: string,
  kind: string,
  over: { privacyClass?: string } = {},
) {
  const extra =
    table === "situation"
      ? {
          cols: ", severity, certainty, planned, validity_status",
          vals: ", 'unknown', 'unknown', false, 'active'",
        }
      : { cols: ", lifecycle", vals: ", 'operational'" };
  await sql.unsafe(
    `INSERT INTO conditions.${table} (id, record, canonical_id, kind, domain, temporality,
       source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
       recorded_at, content_hash, fetched_at${extra.cols})
     VALUES ('${id}', '{}'::jsonb, 'c', '${kind}', 'roads', 'live', 'nl-ndw-events', 'x', 'feed',
       'bulk', '${over.privacyClass ?? "authoritative"}', 'local', 1, now(), 'h', now()${extra.vals})`,
  );
}
