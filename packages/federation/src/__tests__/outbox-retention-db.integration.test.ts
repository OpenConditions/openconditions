import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { type OutboxPage, readOutbox } from "../outbox.js";
import {
  DEFAULT_OUTBOX_RETENTION_SEC,
  OUTBOX_RETENTION_TIER1_FLOOR_SEC,
  pruneOutbox,
} from "../outbox-retention.js";
import {
  incidentDraft,
  situationId,
  startDatabase,
  subscribe,
  writeOwn,
} from "./record-fixtures.integration.js";

let db: Awaited<ReturnType<typeof startDatabase>>;
let sql: postgres.Sql;

/** The ids of a page's records. */
const recordIds = (page: OutboxPage) =>
  page.orderedItems.flatMap((e) => (e.operation === "liveness" ? [] : [e.recordId]));

/** A fixed evaluation instant so every age is deterministic. */
const NOW = "2026-07-15T00:00:00.000Z";
const NOW_MS = Date.parse(NOW);
const DAY_SEC = 86_400;

/** ISO instant `n` days before {@link NOW}. */
function daysAgo(n: number): string {
  return new Date(NOW_MS - n * DAY_SEC * 1000).toISOString();
}

/** Inserts a journal row directly (bypassing the capture) with an explicit
 *  `created_at`, so ages can be seeded across the retention floor. */
async function seedEntry(recordId: string, createdAt: string): Promise<void> {
  await sql`
    INSERT INTO conditions.federation_outbox
      (operation, record_class, record_id, canonical_id, kind, domain, snapshot, created_at)
    VALUES ('create', 'situation', ${recordId}, null, 'incident', 'road',
            ${sql.json({ id: recordId } as never)}, ${createdAt}::timestamptz)`;
}

/** Writes this instance's own situation, which the capture journals at now(). */
async function writeSituation(local: string): Promise<void> {
  await writeOwn(sql, incidentDraft(local));
}

async function survivingRecordIds(): Promise<string[]> {
  const rows = await sql<{ record_id: string }[]>`
    SELECT record_id FROM conditions.federation_outbox ORDER BY seq ASC`;
  return rows.map((r) => r.record_id);
}

beforeAll(async () => {
  db = await startDatabase();
  sql = db.sql;
  // The capture only journals for a subscriber: an instance with no peers
  // must not journal its feed churn. This suite needs a journal to prune.
  await subscribe(sql, "retention");
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.federation_outbox RESTART IDENTITY`;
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
});

describe("pruneOutbox — the composite-cursor serve path is unaffected", () => {
  it("readOutbox still reads forward after old rows are pruned", async () => {
    const base = { txid: "0", seq: 0 };
    await writeSituation("keep-a");
    await writeSituation("keep-b");
    // An already-served old entry, past the floor, that pruning removes.
    await seedEntry("old-journal", daysAgo(40));

    const result = await pruneOutbox(sql, { now: NOW });
    expect(result.deleted).toBe(1);

    // The live pull from the start cursor delivers the surviving entries in
    // (txid, seq) order; the pruned old row is simply gone.
    const page = await readOutbox(sql, { after: base, limit: 500 });
    expect(recordIds(page)).toEqual([situationId("keep-a"), situationId("keep-b")]);
  }, 30_000);

  it("a peer whose cursor already advanced past the pruned range keeps reading forward", async () => {
    const base = { txid: "0", seq: 0 };
    await writeSituation("fwd-a");
    await writeSituation("fwd-b");
    await sql`
      UPDATE conditions.federation_outbox
         SET created_at = CASE WHEN record_id = ${situationId("fwd-a")}
           THEN ${daysAgo(40)}::timestamptz ELSE ${daysAgo(1)}::timestamptz END`;

    const first = await readOutbox(sql, { after: base, limit: 1 });
    expect(recordIds(first)).toEqual([situationId("fwd-a")]);

    expect((await pruneOutbox(sql, { now: NOW })).deleted).toBe(1);
    expect(await survivingRecordIds()).toEqual([situationId("fwd-b")]);
    const second = await readOutbox(sql, { after: first.highWaterMark, limit: 500 });
    expect(recordIds(second)).toEqual([situationId("fwd-b")]);
  }, 30_000);

  it("deletes a backlog larger than one batch across multiple chunks", async () => {
    // Seven prunable rows (all past the 37d floor) plus one that must survive.
    for (let i = 0; i < 7; i++) await seedEntry(`old-${i}`, daysAgo(40 + i));
    await seedEntry("recent", daysAgo(10));

    // Observe PostgreSQL's affected-row count for each actual DELETE.
    const batches: number[] = [];
    const observed = new Proxy(sql, {
      async apply(target, _receiver, [query, ...values]) {
        const result = await target(query as TemplateStringsArray, ...values);
        if (result.command === "DELETE") batches.push(result.count);
        return result;
      },
    });
    const result = await pruneOutbox(observed, { now: NOW, batchSize: 2 });

    expect(batches).toEqual([2, 2, 2, 1]);
    expect(result.deleted).toBe(7);
    expect(await survivingRecordIds()).toEqual(["recent"]);
    // Idempotent under batching: a second pass finds nothing to chunk.
    const again = await pruneOutbox(sql, { now: NOW, batchSize: 2 });
    expect(again.deleted).toBe(0);
    expect(await survivingRecordIds()).toEqual(["recent"]);
  }, 30_000);
});
