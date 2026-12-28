import type { ObservationRevision } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, expect, it } from "vitest";
import { DEFAULT_WRITE_BATCH_SIZE } from "../bulk.js";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { writeSnapshot } from "../write-records.js";
import { FETCHED_AT, observationDraft } from "./drafts.js";

let db: TestDatabase;
let statements = 0;
const ctx = {
  registry: productionRegistry(),
  instanceId: "test.local",
  now: "2026-10-01T10:01:00.000Z",
  complete: false,
  atomicCandidate: true,
};

beforeAll(async () => {
  db = await createTestDatabase({
    pool: {
      debug: (_, query) => {
        if (query.includes("conditions.observation_revision")) statements++;
      },
    },
  });
  await ensureObservationPartitions(db.sql, {
    classes: retentionClasses(ctx.registry),
    now: new Date(ctx.now),
  });
});
afterAll(async () => {
  await db?.close();
});

function revision(featureId: string, rank = "01"): ObservationRevision {
  return {
    featureId,
    property: "traffic.speed",
    measuredAt: FETCHED_AT,
    rank,
    signature: JSON.stringify([featureId, rank]),
    suppressed: false,
  };
}

it("batches distinct keys and rolls back earlier batches on a late equal-rank conflict", async () => {
  const write = (observationRevisions: ObservationRevision[]) =>
    writeSnapshot(db.sql, "batch", {}, { ...ctx, observationRevisions });
  const rows = Array.from({ length: DEFAULT_WRITE_BATCH_SIZE + 1 }, (_, i) => revision(String(i)));
  await write(rows);
  statements = 0;
  await write(rows.toReversed());
  expect(statements).toBeLessThanOrEqual(4);

  const correction = rows.map((r) => revision(r.featureId, "02"));
  // Only the write in the first batch makes this an equal-rank conflict.
  correction[DEFAULT_WRITE_BATCH_SIZE] = { ...correction[0]!, signature: "ambiguous" };
  await expect(write(correction)).rejects.toThrow("ambiguous equal-time");
  const held = await db.sql`SELECT rank, count(*)::int AS n FROM conditions.observation_revision
    WHERE source_id='batch' GROUP BY rank`;
  expect(held).toEqual([{ rank: "01", n: DEFAULT_WRITE_BATCH_SIZE + 1 }]);
});

it("checks repeated keys against preceding writes and keeps an accepted suppression in force for the poll", async () => {
  const source = "nl-ndw-flow";
  const id = "oc:feature:nl-ndw-flow:s1";
  const speed = observationDraft(
    "traffic.speed",
    { type: "quantity", value: 80, unit: "km/h" },
    { aggregation: "mean" },
  );
  const write = (observationRevisions: ObservationRevision[]) =>
    writeSnapshot(db.sql, source, { observations: [speed] }, { ...ctx, observationRevisions });
  await write([revision(id)]);
  const result = await write([
    { ...revision(id, "03"), suppressed: true },
    revision("other"),
    { ...revision(id, "02"), suppressed: true },
    revision(id, "04"),
  ]);
  expect(result.observations).toMatchObject({ latest: 0, unchanged: 0, ended: 1 });
  const latest = await db.sql`SELECT expires_at, effective_until, reading->>'validUntil' AS until,
    reading#>>'{freshness,expiresAt}' AS expiry FROM conditions.observation_latest WHERE source_id=${source}`;
  expect(latest).toEqual([
    {
      expires_at: new Date(ctx.now),
      effective_until: new Date(ctx.now),
      until: ctx.now,
      expiry: ctx.now,
    },
  ]);
  const held = await db.sql`SELECT rank, suppressed FROM conditions.observation_revision
    WHERE source_id=${source} AND feature_id=${id}`;
  expect(held).toEqual([{ rank: "04", suppressed: false }]);

  await expect(
    write([revision(id, "05"), { ...revision(id, "05"), signature: "conflict" }]),
  ).rejects.toThrow("ambiguous equal-time");
});

it("matches authority by source, feature and property before comparing clocks and ranks", async () => {
  const write = (source: string, observationRevisions: ObservationRevision[]) =>
    writeSnapshot(db.sql, source, {}, { ...ctx, observationRevisions });
  const speed = revision("site", "Z");
  const los = { ...revision("site", "03"), property: "traffic.los" };
  const other = { ...revision("second", "02"), suppressed: true };
  await write("local", [speed, los, other]);
  await write("remote", [{ ...speed, rank: "zz" }]);
  const result = await write("local", [
    // The same instant and signature can change the suppression flag.
    { ...other, measuredAt: "2026-10-01T12:00:00+02:00", suppressed: false },
    { ...los, measuredAt: "2026-10-01T09:59:59Z", rank: "99", suppressed: true },
    // JavaScript orders this rank after "Z" regardless of the database collation.
    { ...speed, rank: "a", signature: "corrected", suppressed: true },
  ]);
  expect(result.observations.ended).toBe(0);
  const rows = await db.sql`SELECT feature_id, property, rank, suppressed
    FROM conditions.observation_revision WHERE source_id='local' ORDER BY feature_id, property`;
  expect(rows).toEqual([
    { feature_id: "second", property: "traffic.speed", rank: "02", suppressed: false },
    { feature_id: "site", property: "traffic.los", rank: "03", suppressed: false },
    { feature_id: "site", property: "traffic.speed", rank: "a", suppressed: true },
  ]);
});
