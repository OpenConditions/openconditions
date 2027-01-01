import { ERASURE_TOLD_SEC } from "@openconditions/core/server";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EVENTS_SERVED_SEC, OUTBOX_RETENTION_SEC, pruneOutbox } from "../outbox-retention.js";

let db: TestDatabase;
let sql: postgres.Sql;

/** A fixed evaluation instant so every age is deterministic. */
const NOW = "2026-07-15T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY_SEC = 86_400;

/** ISO instant `n` days before {@link NOW}. */
function daysAgo(n: number): string {
  return new Date(NOW_MS - n * DAY_SEC * 1000).toISOString();
}

const versions = new Map<string, number>();

/**
 * Journals one event of `source` at `createdAt`, in a version of its own, so
 * ages can be seeded across the retention floor.
 */
async function seedEntry(recordId: string, createdAt: string, source = "events"): Promise<void> {
  const version = (versions.get(source) ?? 0) + 1;
  versions.set(source, version);
  await sql`
    INSERT INTO conditions.source_publication (source_id, version) VALUES (${source}, ${version})
    ON CONFLICT (source_id) DO UPDATE SET version = excluded.version`;
  await sql`
    INSERT INTO conditions.federation_outbox
      (source_id, version, ordinal, position, operation, record_class, record_id, kind, domain, revision,
       snapshot, after, created_at)
    VALUES (${source}, ${version}, 1, ${version}, 'create', 'situation', ${recordId}, 'incident', 'roads', 1,
            ${sql.json({ id: recordId })}, '{"bbox":null}', ${createdAt}::timestamptz)`;
}

async function survivingRecordIds(): Promise<string[]> {
  const rows = await sql<{ record_id: string }[]>`
    SELECT record_id FROM conditions.federation_outbox ORDER BY seq ASC`;
  return rows.map((r) => r.record_id);
}

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.federation_outbox, conditions.source_publication RESTART IDENTITY`;
  versions.clear();
});

describe("pruneOutbox — how long the journal is kept", () => {
  it("deletes only rows older than the computed floor, returns count + floorIso", async () => {
    await seedEntry("recent-10d", daysAgo(10));
    await seedEntry("edge-36d", daysAgo(36));
    await seedEntry("past-38d", daysAgo(38));
    await seedEntry("old-40d", daysAgo(40));

    const result = await pruneOutbox(sql, { now: NOW });

    const floorSec = OUTBOX_RETENTION_SEC;
    expect(floorSec).toBe(EVENTS_SERVED_SEC + 7 * DAY_SEC);
    expect(result.floorIso).toBe(new Date(NOW_MS - floorSec * 1000).toISOString());
    expect(result.deleted).toBe(2);
    expect(await survivingRecordIds()).toEqual(["recent-10d", "edge-36d"]);
  }, 30_000);

  it("keeps what peers are told of an erasure until no grant that stood then is answered any more", async () => {
    const kept = ERASURE_TOLD_SEC / DAY_SEC;
    expect(kept).toBe(67);
    for (const [position, age] of [
      [1, 40],
      [2, kept - 1],
      [3, kept + 1],
    ] as const) {
      await sql`
        INSERT INTO conditions.federation_erasure
          (source_id, version, ordinal, record_class, position, referred, erased_at)
        VALUES ('s', ${position}, 1, 'situation', ${position}, false, ${daysAgo(age)})`;
    }
    await pruneOutbox(sql, { now: NOW });
    const left = await sql<{ position: string }[]>`
      SELECT position FROM conditions.federation_erasure ORDER BY version`;
    expect(left.map((row) => Number(row.position))).toEqual([1, 2]);
  }, 30_000);

  it("is idempotent: a second prune deletes nothing", async () => {
    await seedEntry("recent-5d", daysAgo(5));
    await seedEntry("old-50d", daysAgo(50));

    const first = await pruneOutbox(sql, { now: NOW });
    expect(first.deleted).toBe(1);

    const second = await pruneOutbox(sql, { now: NOW });
    expect(second.deleted).toBe(0);
    expect(await survivingRecordIds()).toEqual(["recent-5d"]);
  }, 30_000);

  it("survives a row exactly at the floor (strict `<`, not `<=`)", async () => {
    // now - floorSec exactly: must NOT be pruned (the delete predicate is `<`).
    await seedEntry("exactly-at-floor", daysAgo(OUTBOX_RETENTION_SEC / DAY_SEC));
    await seedEntry(
      "one-sec-past-floor",
      new Date(NOW_MS - (OUTBOX_RETENTION_SEC + 1) * 1000).toISOString(),
    );

    const result = await pruneOutbox(sql, { now: NOW });

    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["exactly-at-floor"]);
  }, 30_000);

  it("deletes a backlog larger than one batch across multiple chunks", async () => {
    // Seven prunable rows (all past the 37d floor) plus one that must survive.
    for (let i = 0; i < 7; i++) await seedEntry(`old-${i}`, daysAgo(40 + i));
    await seedEntry("recent", daysAgo(10));

    const result = await pruneOutbox(sql, { now: NOW, batchSize: 2 });

    expect(result.deleted).toBe(7);
    expect(await survivingRecordIds()).toEqual(["recent"]);
    // Idempotent under batching: a second pass finds nothing to chunk.
    const again = await pruneOutbox(sql, { now: NOW, batchSize: 2 });
    expect(again.deleted).toBe(0);
    expect(await survivingRecordIds()).toEqual(["recent"]);
  }, 30_000);

  it("remembers how far each source's events went after the last one is gone", async () => {
    await seedEntry("a1", daysAgo(50));
    await seedEntry("a2", daysAgo(40));
    await seedEntry("a3", daysAgo(10));
    await seedEntry("b1", daysAgo(40), "other");
    await pruneOutbox(sql, { now: NOW });
    const floors = () =>
      sql`SELECT source_id, (event_floors #>> '{situation,version}')::int AS event_floor FROM conditions.source_publication
        ORDER BY source_id`;
    expect(await floors()).toEqual([
      { source_id: "events", event_floor: 2 },
      { source_id: "other", event_floor: 1 },
    ]);
    await pruneOutbox(sql, { now: new Date(NOW_MS + 90 * DAY_SEC * 1000).toISOString() });
    expect(await survivingRecordIds()).toEqual([]);
    expect(await floors()).toEqual([
      { source_id: "events", event_floor: 3 },
      { source_id: "other", event_floor: 1 },
    ]);
  }, 30_000);
});
