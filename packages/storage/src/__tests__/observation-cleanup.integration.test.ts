import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { beforeEach, expect, it } from "vitest";
import { pruneObservationMetadata } from "../observation-cleanup.js";
import {
  dropExpiredObservationPartitions,
  ensureObservationPartitions,
  retentionClasses,
} from "../observation-partitions.js";
import { pruneRollups, rollupObservations } from "../observation-rollup.js";
import { writeSnapshot } from "../write-records.js";
import { observationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

const registry = productionRegistry();
const now = "2026-10-01T10:00:05.000Z";
const later = "2026-11-20T10:00:05.000Z";
const source = "nl-ndw-flow";
let sql: postgres.Sql;
useStorageDatabase(registry, now, (db) => {
  sql = db.sql;
});
beforeEach(async () => {
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(now),
  });
  await sql`TRUNCATE conditions.observation_latest, conditions.observation_descriptor,
   conditions.observation, conditions.observation_rollup_progress, conditions.observation_cleanup,
   conditions.contributor_receipt, conditions.sensor_baseline, conditions.segment_profile CASCADE`;
});

const speed = (site: string, provider: string, at = "2026-10-01T10:00:00.000Z") => {
  const draft = observationDraft(
    "traffic.speed",
    { type: "quantity", value: 55, unit: "km/h" },
    {
      at,
      aggregation: "mean",
      subject: { kind: "feature", featureId: `oc:feature:${source}:${site}` },
      freshness: { fetchedAt: now, expiresAt: "2026-10-01T10:10:00.000Z" },
    },
  );
  return {
    ...draft,
    provenance: {
      ...(draft["provenance"] as object),
      attribution: { provider, license: "CC0-1.0" },
    },
  };
};
const write = async (...observations: ReturnType<typeof speed>[]) => {
  const result = await writeSnapshot(
    sql,
    source,
    { observations },
    { registry, instanceId: "test.local", complete: false, now },
  );
  expect(result.rejected).toEqual([]);
};
const sweep = (batchSize?: number) =>
  pruneObservationMetadata(sql, { now: later, historyDays: 7, batchSize });
const credits = async () =>
  (
    await sql`SELECT provenance #>> '{attribution,provider}' AS provider FROM conditions.contributor_receipt ORDER BY 1`
  ).map((r) => r.provider);

it("keeps acquired rights through partition drop, rollup expiry and independent derived owners", async () => {
  await write(speed("a", "First"));
  await write(speed("a", "Second", "2026-10-01T10:00:03.000Z"));
  await write(speed("a", "Third", "2026-10-01T10:00:03.000Z"));
  expect(await sweep()).toMatchObject({ series: 0, descriptors: 1, receipts: 1 });
  expect(await credits()).toEqual(["First", "Third"]);
  await rollupObservations(sql, {
    registry,
    period: "hourly",
    now: new Date("2026-10-02T10:00:00Z"),
  });
  await dropExpiredObservationPartitions(sql, { registry, now: new Date(later) });
  expect(await sweep()).toMatchObject({ series: 0, descriptors: 2, receipts: 0 });
  await sql`INSERT INTO conditions.sensor_baseline
 (subject_key,source,dow_bucket,tod_bucket,free_flow_kph,method,sample_count,computed_at,contributor_receipt_ids)
 SELECT 'other',${source},-1,-1,50,'derived',30,${now},ARRAY[id] FROM conditions.contributor_receipt
 WHERE provenance #>> '{attribution,provider}'='First'`;
  await sql`INSERT INTO conditions.segment_profile
 (segment_id,from_fraction,to_fraction,dow,tod_hour,speed_kph,sample_count,computed_at,contributor_receipt_ids)
 SELECT 'other',0,1,1,10,50,30,now(),ARRAY[id] FROM conditions.contributor_receipt
 WHERE provenance #>> '{attribution,provider}'='Third'`;
  await pruneRollups(sql, { registry, now: new Date(later), hourlyDays: 35, dailyDays: 400 });
  expect(await sweep()).toMatchObject({ series: 1, receipts: 0 });
  expect(await credits()).toEqual(["First", "Third"]);
  await sql`DELETE FROM conditions.sensor_baseline`;
  expect((await sweep()).receipts).toBe(1);
  expect(await credits()).toEqual(["Third"]);
  await sql`DELETE FROM conditions.segment_profile`;
  expect((await sweep()).receipts).toBe(1);
  expect(await credits()).toEqual([]);
});

it("resumes a bounded pass after failure and safely restarts if a restore loses the cursor", async () => {
  await write(speed("a", "A"), speed("b", "B"), speed("c", "C"));
  await sql`DELETE FROM conditions.observation`;
  await sql`UPDATE conditions.observation_latest SET expires_at = '2027-01-01' WHERE feature_id LIKE '%:c'`;
  expect(await sweep(1)).toMatchObject({ descriptors: 1, series: 1 });
  const before = await sql`SELECT * FROM conditions.observation_cleanup WHERE kind='descriptor'`;
  await sql`CREATE FUNCTION refuse_cleanup() RETURNS trigger LANGUAGE plpgsql AS $$
 BEGIN RAISE EXCEPTION 'interrupted'; END $$`;
  await sql`CREATE TRIGGER interrupt BEFORE DELETE ON conditions.observation_descriptor FOR EACH ROW EXECUTE FUNCTION refuse_cleanup()`;
  await expect(sweep(1)).rejects.toThrow("interrupted");
  expect(await sql`SELECT * FROM conditions.observation_cleanup WHERE kind='descriptor'`).toEqual(
    before,
  );
  await sql`DROP TRIGGER interrupt ON conditions.observation_descriptor`;
  await sql`TRUNCATE conditions.observation_cleanup`;
  for (let i = 0; i < 5; i++) {
    const result = await sweep(1);
    expect(Math.max(result.descriptors, result.series, result.receipts)).toBeLessThanOrEqual(1);
  }
  expect(await credits()).toEqual(["C"]);
  expect(await sql`SELECT id FROM conditions.observation_descriptor`).toHaveLength(0);
});

it("defers a source in publication and rechecks every owner on the next pass", async () => {
  await write(speed("a", "Same"));
  await sql`DELETE FROM conditions.observation`;
  await sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${source}))`;
    expect(await sweep()).toMatchObject({ descriptors: 0, series: 0, receipts: 0 });
  });
  await write(speed("a", "Same", "2026-10-01T10:00:03.000Z"));
  expect(await sweep()).toMatchObject({ descriptors: 0, series: 0, receipts: 0 });
  expect(await credits()).toEqual(["Same"]);
});

it("reclaims a vanished speed site without an explicit expiry and retains a referenced site", async () => {
  await write(speed("a", "A"), speed("b", "B"));
  await sql`DELETE FROM conditions.observation`;
  await sql`UPDATE conditions.observation_latest SET expires_at=NULL`;
  await sql`INSERT INTO conditions.segment_observation(segment_id,from_fraction,to_fraction,source,source_tier,speed_sites,observed_at,los,confidence_score)
 SELECT 's',0,1,${source},'authoritative',ARRAY[series_id],${now},'free_flow',1 FROM conditions.observation_latest WHERE feature_id LIKE '%:b'`;
  expect(await sweep()).toMatchObject({ series: 1, receipts: 1 });
  expect(await credits()).toEqual(["B"]);
  await sql`DELETE FROM conditions.segment_observation`;
  expect(await sweep()).toMatchObject({ series: 1, receipts: 1 });
});
