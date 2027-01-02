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
import { featureDraft, observationDraft } from "./drafts.js";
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
   conditions.observation, conditions.observation_rollup_progress, conditions.observation_cleanup, conditions.observation_turnover,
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

it("retires only removed channel definitions of a restated site, even after a partial update", async () => {
  const site = "stable";
  const put = async (keys: string[], at: string, completeSeries: boolean, read = keys) => {
    const feature = featureDraft(site, 0, {
      components: keys.map((key) => ({
        key,
        kind: "sensor_channel",
        details: { kind: "sensor_channel", v: 1, property: "traffic.speed" },
      })),
    });
    const observations = read.map((key) =>
      observationDraft(
        "traffic.speed",
        { type: "quantity", value: 55, unit: "km/h" },
        {
          at,
          aggregation: "mean",
          subject: { kind: "feature", featureId: feature["id"], componentKey: key },
          provenance: {
            ...(feature["provenance"] as object),
            attribution: { provider: key, license: "CC0-1.0" },
          },
          freshness: { fetchedAt: at },
        },
      ),
    );
    const result = await writeSnapshot(
      sql,
      source,
      { features: [feature], observations },
      {
        registry,
        instanceId: "test.local",
        complete: false,
        stableSeries: true,
        completeSeries,
        now: at,
      },
    );
    expect(result.rejected).toEqual([]);
    return result.observations.ended;
  };
  const live = async () =>
    (
      await sql`SELECT component_key FROM conditions.observation_latest
    WHERE expires_at IS NULL ORDER BY component_key`
    ).map((r) => r.component_key);
  await put(["a", "b", "c"], now, true);
  expect(await put(["b", "c"], "2026-10-01T10:01:00Z", false, ["b"])).toBe(0);
  expect(await live()).toEqual(["a", "b", "c"]);
  expect(await put(["b", "c"], "2026-10-01T10:02:00Z", true, ["b"])).toBe(1);
  expect(await live()).toEqual(["b", "c"]);
  expect(await credits()).toEqual(["a", "b", "c"]);
  expect(await sweep()).toMatchObject({ series: 1, receipts: 1 });
  expect(await credits()).toEqual(["b", "c"]);
  expect(await live()).toEqual(["b", "c"]);

  // One new name at a time must still trip the rolling majority guard.
  await put(["b", "d"], "2026-10-01T10:03:00Z", true);
  const ledger = await sql`SELECT state FROM conditions.observation_turnover`;
  await expect(put(["d", "e"], "2026-10-01T10:04:00Z", true)).rejects.toThrow(
    /2 of 2 series of traffic.speed\/channel replaced within a day/,
  );
  expect(await sql`SELECT state FROM conditions.observation_turnover`).toEqual(ledger);
  expect(await live()).toEqual(["b", "d"]);
  expect(
    await sql`SELECT key FROM conditions.feature_component WHERE feature_id=${`oc:feature:${source}:${site}`} ORDER BY key`,
  ).toEqual([{ key: "b" }, { key: "d" }]);
  expect(await sweep()).toMatchObject({ series: 1, receipts: 1 });
  expect(await credits()).toEqual(["b", "d"]);
});

it("reclaims orphaned traffic channels but respects the deadlines of live and future readings", async () => {
  const feature = featureDraft("remaining", 1);
  const channel = (site: string, key: string, over: Record<string, unknown> = {}) =>
    observationDraft(
      "traffic.volume",
      { type: "quantity", value: 123, unit: "1/h" },
      {
        subject: { kind: "feature", featureId: `oc:feature:${source}:${site}`, componentKey: key },
        ...over,
      },
    );
  const first = await writeSnapshot(
    sql,
    source,
    {
      features: [feature],
      observations: [
        channel("gone", "orphan"),
        channel("remaining", "expiry", {
          freshness: { fetchedAt: now, expiresAt: "2026-12-01T10:00:00Z" },
        }),
        channel("remaining", "valid", { validUntil: "2026-12-01T10:00:00Z" }),
        channel("remaining", "future", { at: "2026-12-01T10:00:00Z" }),
      ],
    },
    { registry, instanceId: "test.local", complete: false, now },
  );
  expect(first.rejected).toEqual([]);
  const result = await writeSnapshot(
    sql,
    source,
    { features: [feature] },
    { registry, instanceId: "test.local", complete: false, completeSeries: true, now },
  );
  expect(result.observations.ended).toBe(0);
  expect(await sweep()).toMatchObject({ series: 1 });
  expect(
    await sql`SELECT component_key FROM conditions.observation_latest ORDER BY component_key`,
  ).toEqual([{ component_key: "expiry" }, { component_key: "future" }, { component_key: "valid" }]);
});
