import { ERASURE_TOLD_SEC } from "@openconditions/core/server";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_OUTBOX_RETENTION_SEC,
  OUTBOX_RETENTION_TIER1_FLOOR_SEC,
  pruneOutbox,
} from "../outbox-retention.js";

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
      (source_id, version, ordinal, operation, record_class, record_id, kind, domain, revision,
       snapshot, after, created_at)
    VALUES (${source}, ${version}, 1, 'create', 'situation', ${recordId}, 'incident', 'roads', 1,
            ${sql.json({ id: recordId })}, '{"bbox":null,"priority":true}', ${createdAt}::timestamptz)`;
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

describe("pruneOutbox — the tier-time-floor retention bound", () => {
  it("deletes only rows older than the computed floor, returns count + floorIso", async () => {
    await seedEntry("recent-10d", daysAgo(10));
    await seedEntry("edge-36d", daysAgo(36));
    await seedEntry("past-38d", daysAgo(38));
    await seedEntry("old-40d", daysAgo(40));

    const result = await pruneOutbox(sql, { now: NOW });

    // Default floor = Tier-1 (30d) + 7d safety margin = 37 days.
    const floorSec = DEFAULT_OUTBOX_RETENTION_SEC;
    expect(floorSec).toBe(OUTBOX_RETENTION_TIER1_FLOOR_SEC + 7 * DAY_SEC);
    expect(result.floorIso).toBe(new Date(NOW_MS - floorSec * 1000).toISOString());
    expect(result.deleted).toBe(2);
    expect(await survivingRecordIds()).toEqual(["recent-10d", "edge-36d"]);
  }, 30_000);

  it("keeps an erasure until no grant that stood then is answered any more", async () => {
    const erase = (recordId: string) => sql`
      UPDATE conditions.federation_outbox
         SET operation = 'delete', snapshot = NULL, after = NULL, tombstone_reason = 'rights_revoked'
       WHERE record_id = ${recordId}`;
    const kept = ERASURE_TOLD_SEC / DAY_SEC;
    expect(kept).toBe(67);
    for (const [name, age] of [
      ["ended-40d", 40],
      ["told-40d", 40],
      ["told-66d", kept - 1],
      ["over-68d", kept + 1],
    ] as const) {
      await seedEntry(name, daysAgo(age));
      if (name !== "ended-40d") await erase(name);
    }
    expect((await pruneOutbox(sql, { now: NOW, batchSize: 1 })).deleted).toBe(2);
    expect(await survivingRecordIds()).toEqual(["told-40d", "told-66d"]);
    expect((await pruneOutbox(sql, { now: NOW })).deleted).toBe(0);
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

  it("never lets the floor fall below the Tier-1 window plus safety margin even with a tiny retentionSec", async () => {
    await seedEntry("twenty-20d", daysAgo(20));
    await seedEntry("forty-40d", daysAgo(40));

    const result = await pruneOutbox(sql, { now: NOW, retentionSec: DAY_SEC });

    // max(1d, 30d + 7d margin, 0) = 37d, applied UNCONDITIONALLY — the margin is
    // never dropped, so the archive-redirect's pre-window rows always survive.
    expect(result.floorIso).toBe(
      new Date(NOW_MS - DEFAULT_OUTBOX_RETENTION_SEC * 1000).toISOString(),
    );
    // The bare Tier-1 floor (30d) still holds strictly below the effective floor.
    expect(DEFAULT_OUTBOX_RETENTION_SEC).toBeGreaterThan(OUTBOX_RETENTION_TIER1_FLOOR_SEC);
    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["twenty-20d"]);
  }, 30_000);

  it("survives a row exactly at the floor (strict `<`, not `<=`)", async () => {
    // now - floorSec exactly: must NOT be pruned (the delete predicate is `<`).
    await seedEntry("exactly-at-floor", daysAgo(DEFAULT_OUTBOX_RETENTION_SEC / DAY_SEC));
    await seedEntry(
      "one-sec-past-floor",
      new Date(NOW_MS - (DEFAULT_OUTBOX_RETENTION_SEC + 1) * 1000).toISOString(),
    );

    const result = await pruneOutbox(sql, { now: NOW });

    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["exactly-at-floor"]);
  }, 30_000);

  it("fails CLOSED on a provided-but-unparseable archiveHighWaterIso (does not prune)", async () => {
    await seedEntry("old-60d", daysAgo(60));

    // An empty string (the Compose `${VAR:-}` trap) or garbage must THROW, never
    // silently skip the guard and delete un-archived pre-window rows.
    await expect(pruneOutbox(sql, { now: NOW, archiveHighWaterIso: "" })).rejects.toThrow(
      TypeError,
    );
    await expect(pruneOutbox(sql, { now: NOW, archiveHighWaterIso: "not-a-date" })).rejects.toThrow(
      /archiveHighWaterIso/,
    );

    // Nothing was deleted — the throw happened before the DELETE.
    expect(await survivingRecordIds()).toEqual(["old-60d"]);
  }, 30_000);

  it("widens the floor to a governance window that exceeds Tier-1", async () => {
    await seedEntry("forty-40d", daysAgo(40));
    await seedEntry("seventy-70d", daysAgo(70));

    // governanceWindowSec = 60 days > Tier-1 30d and > default; floor = 60d.
    const result = await pruneOutbox(sql, {
      now: NOW,
      retentionSec: DAY_SEC,
      governanceWindowSec: 60 * DAY_SEC,
    });

    expect(result.floorIso).toBe(new Date(NOW_MS - 60 * DAY_SEC * 1000).toISOString());
    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["forty-40d"]);
  }, 30_000);

  it("archive-coverage guard: never prunes past what the archive has captured", async () => {
    await seedEntry("forty-40d", daysAgo(40));
    await seedEntry("sixty-60d", daysAgo(60));

    // Default floor = 37d, but the archive has only durably captured up to 50d
    // ago. Effective cutoff = min(now-37d, now-50d) = now-50d, so the 40-day-old
    // row (past the window but NEWER than the archive high-water) SURVIVES.
    const result = await pruneOutbox(sql, {
      now: NOW,
      archiveHighWaterIso: daysAgo(50),
    });

    // floorIso is still the retention floor (37d), not the effective cutoff.
    expect(result.floorIso).toBe(
      new Date(NOW_MS - DEFAULT_OUTBOX_RETENTION_SEC * 1000).toISOString(),
    );
    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["forty-40d"]);
  }, 30_000);

  it("archive high-water newer than the floor never widens pruning past the floor", async () => {
    await seedEntry("recent-10d", daysAgo(10));
    await seedEntry("past-40d", daysAgo(40));

    // Archive captured up to 5 days ago (newer than the 37d floor). The floor
    // still protects everything inside 37d; cutoff stays at the floor.
    const result = await pruneOutbox(sql, {
      now: NOW,
      archiveHighWaterIso: daysAgo(5),
    });

    expect(result.deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual(["recent-10d"]);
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
      sql`SELECT source_id, event_floor::int AS event_floor FROM conditions.source_publication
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
