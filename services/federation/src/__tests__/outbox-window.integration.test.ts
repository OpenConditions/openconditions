import {
  encodeOutboxCursor,
  type OutboxCursor,
  type OutboxPage,
  readOutbox,
} from "@openconditions/federation";
import { pruneOutbox } from "@openconditions/storage";
import type postgres from "postgres";
import { beforeAll, describe, expect, it } from "vitest";
import type { ArchiveManifest } from "../archive.js";
import {
  OUTBOX_WINDOW_TIER_0_SEC,
  OUTBOX_WINDOW_TIER_1_SEC,
  outboxWindowForTier,
  readOutboxWindow,
} from "../outbox-window.js";
import { dedicatedDatabase, suiteResources } from "./dedicated-database.integration.js";
import { syncNdwSource } from "./ndw-fixtures.js";
import { ownSituation, setOutboxAge, situationId, storeSituation } from "./record-fixtures.js";

let sql: postgres.Sql;
const resources = suiteResources();

const NOW = "2026-07-13T12:00:00.000Z";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** The latest archive, built an hour ago, which a beyond-window page names. */
const ARCHIVE: ArchiveManifest = archiveBuiltAt(new Date(Date.parse(NOW) - HOUR).toISOString());

function archiveBuiltAt(builtAt: string): ArchiveManifest {
  const file = (cls: string) => ({
    url: `https://conditions.example.org/archive/archive-${cls}-${builtAt.slice(0, 10)}.parquet`,
    sha256: "0".repeat(64),
    bytes: 1,
  });
  return {
    builtAt,
    files: {
      situation: file("situation"),
      feature: file("feature"),
      offer: file("offer"),
      observation: file("observation"),
    },
  };
}

/** The current maximum committed composite `(txid, seq)` cursor. */
async function frontier(): Promise<OutboxCursor> {
  const [row] = await sql<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox AS o
    ORDER BY o.txid DESC, o.seq DESC
    LIMIT 1`;
  return row ? { txid: row.txid, seq: Number(row.seq) } : { txid: "0", seq: 0 };
}

/** Stores one of this instance's situations and backdates its journal entry. */
async function seed(local: string, msAgo?: number): Promise<void> {
  await storeSituation(sql, ownSituation(local));
  if (msAgo !== undefined) await setOutboxAge(sql, situationId(local), msAgo, NOW);
}

const ids = (page: OutboxPage) => page.orderedItems.map((e) => e.recordId);

beforeAll(async () => {
  // Keep reads and the flush of their per-backend statistics on one connection.
  sql = await dedicatedDatabase(resources, "outbox-window.integration.test", { max: 1 });
  await syncNdwSource(sql);
  // Reserve sequence numbers 9 and 10 for the digit-boundary case regardless of test order.
  await sql`ALTER TABLE conditions.federation_outbox ALTER COLUMN seq RESTART WITH 11`;
}, 120_000);

describe("outboxWindowForTier", () => {
  it("floors Tier 0 at 24 hours", () => {
    expect(outboxWindowForTier(0)).toEqual({ maxAgeSec: OUTBOX_WINDOW_TIER_0_SEC });
    expect(OUTBOX_WINDOW_TIER_0_SEC).toBe(86_400);
  });

  it("floors Tier 1 at 30 days", () => {
    expect(outboxWindowForTier(1)).toEqual({ maxAgeSec: OUTBOX_WINDOW_TIER_1_SEC });
    expect(OUTBOX_WINDOW_TIER_1_SEC).toBe(2_592_000);
  });

  it("floors Tier 2 at >= 30 days (default equals Tier 1; a longer window widens it)", () => {
    expect(outboxWindowForTier(2).maxAgeSec).toBeGreaterThanOrEqual(OUTBOX_WINDOW_TIER_1_SEC);
    expect(outboxWindowForTier(2, 7_776_000).maxAgeSec).toBe(7_776_000);
    // A configured window shorter than Tier 1 can never shrink a governance anchor.
    expect(outboxWindowForTier(2, 3_600).maxAgeSec).toBe(OUTBOX_WINDOW_TIER_1_SEC);
  });
});

describe("readOutboxWindow — the tier-bounded time floor", () => {
  it("serves a Tier-1 peer entries within 30 days and omits older ones", async () => {
    const base = await frontier();
    await seed("bf-t1-recent", 20 * DAY);
    await seed("bf-t1-old", 40 * DAY);

    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(ids(page)).toContain(situationId("bf-t1-recent"));
    expect(ids(page)).not.toContain(situationId("bf-t1-old"));
    expect(page.orderedItems[0]).toMatchObject({ recordClass: "situation", operation: "create" });
    // The 40-day entry is beyond the window ⇒ redirect to the static archive.
    expect(page.beyondWindow).toBe(true);
    expect(page.archive).toEqual(ARCHIVE);
  }, 30_000);

  it("serves a Tier-0 peer only the last 24 hours", async () => {
    const base = await frontier();
    await seed("bf-t0-fresh", 2 * HOUR);
    await seed("bf-t0-stale", 2 * DAY);

    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 0,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(ids(page)).toContain(situationId("bf-t0-fresh"));
    expect(ids(page)).not.toContain(situationId("bf-t0-stale"));
    expect(page.beyondWindow).toBe(true);
    expect(page.archive).toEqual(ARCHIVE);
  }, 30_000);

  it("within the window returns the SAME composite-cursor entries as the outbox (gap-free)", async () => {
    const base = await frontier();
    await seed("bf-par-a", 1 * HOUR);
    await seed("bf-par-b", 2 * HOUR);
    await seed("bf-par-c", 3 * HOUR);

    const windowed = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    const outbox = await readOutbox(sql, { after: base, limit: 500 });

    expect(ids(windowed)).toEqual(ids(outbox));
    expect(ids(windowed)).toEqual(["bf-par-a", "bf-par-b", "bf-par-c"].map(situationId));
    expect(windowed.highWaterMark).toBe(outbox.highWaterMark);
    // Nothing before the floor after this cursor ⇒ no archive redirect.
    expect(windowed.beyondWindow).toBeUndefined();
    expect(windowed.archive).toBeUndefined();
  }, 30_000);

  it("narrows a page with the subscriber's record filter", async () => {
    const base = await frontier();
    await storeSituation(sql, ownSituation("bf-filter-works", { kind: "roadworks" }));
    await seed("bf-filter-incident");

    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      filter: { classes: ["situation"], kinds: ["roadworks"] },
      limit: 500,
    });
    expect(ids(page)).toEqual([situationId("bf-filter-works")]);
  }, 30_000);

  it("flags beyondWindow with the archive link when the cursor sits before the floor", async () => {
    const base = await frontier();
    await seed("bf-before-floor", 45 * DAY);

    // The range reaches the archive even if the subscriber excludes situations.
    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      filter: { classes: ["feature"] },
      archive: ARCHIVE,
      limit: 500,
    });
    expect(ids(page)).not.toContain(situationId("bf-before-floor"));
    expect(page.beyondWindow).toBe(true);
    expect(page.archive).toEqual(ARCHIVE);

    // A cursor exactly at the pre-floor entry drops the redirect.
    const advanced = await readOutboxWindow(sql, {
      after: encodeOutboxCursor(await frontier()),
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(advanced.beyondWindow).toBeUndefined();
  }, 30_000);

  it("advances past settled sequences 9 and 10 in one transaction without a second redirect", async () => {
    const after = await frontier();
    const [row] = await sql<{ txid: string }[]>`
      INSERT INTO conditions.federation_outbox
        (seq, source_id, version, ordinal, position, operation, record_class, record_id, kind, domain,
         revision, tombstone_reason, created_at)
      SELECT n, 'bf-digit', 1, n, n, 'delete', 'situation', 'oc:situation:nl-ndw-events:bf-digit-' || n,
             'incident', 'roads', 1, 'withdrawn', ${NOW}::timestamptz - interval '40 days'
        FROM generate_series(9, 10) AS n
      RETURNING txid::text`;
    const expected = `${row!.txid}.10`;
    const page = await readOutboxWindow(sql, { after, tier: 1, now: NOW, archive: ARCHIVE });
    expect(page.beyondWindow).toBe(true);
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).toBe(expected);
    expect(await frontier()).toEqual({ txid: row!.txid, seq: 10 });
    const next = await readOutboxWindow(sql, {
      after: page.highWaterMark,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
    });
    expect(next.beyondWindow).toBeUndefined();
    expect(next.highWaterMark).toBe(expected);
  }, 30_000);

  it("resumes inside a large pre-floor transaction without rereading it once caught up", async () => {
    const offset = Number.MAX_SAFE_INTEGER - 5000;
    await sql`
      INSERT INTO conditions.federation_outbox
        (seq, source_id, version, ordinal, position, operation, record_class, record_id, kind, domain,
         revision, tombstone_reason, created_at)
      SELECT ${offset}::bigint + n, 'bf-old', 1, n, n, 'delete', 'situation', 'bf-old-' || n,
             'incident', 'roads', 1, 'withdrawn', ${NOW}::timestamptz - interval '25 hours'
        FROM generate_series(1, 5000) AS n`;
    await sql`ANALYZE conditions.federation_outbox`;
    const { txid } = await frontier();
    const page = await readOutboxWindow(sql, {
      after: `${txid}.${Number.MAX_SAFE_INTEGER - 1}`,
      tier: 0,
      now: NOW,
      archive: ARCHIVE,
    });
    expect(page.orderedItems).toEqual([]);
    expect(page.beyondWindow).toBe(true);
    expect(page.archive).toEqual(ARCHIVE);
    expect(page.highWaterMark).toBe(`${txid}.${Number.MAX_SAFE_INTEGER}`);

    // Count heap visits across both journal reads. Allow less than 1% of the fixture.
    const visits = async () => {
      await sql`SELECT pg_stat_force_next_flush()`;
      const [row] = await sql<{ visits: number }[]>`
        SELECT (seq_tup_read + idx_tup_fetch)::int AS visits FROM pg_stat_user_tables
        WHERE relid = 'conditions.federation_outbox'::regclass`;
      return row!.visits;
    };
    // A custom plan can mask a full scan by choosing a bitmap for this cursor.
    await sql`SET plan_cache_mode = force_generic_plan`;
    try {
      const before = await visits();
      const next = await readOutboxWindow(sql, { after: page.highWaterMark, tier: 0, now: NOW });
      expect(next.beyondWindow).toBeUndefined();
      expect(next.highWaterMark).toBe(page.highWaterMark);
      expect((await visits()) - before).toBeLessThan(50);
    } finally {
      await sql`RESET plan_cache_mode`;
    }
  }, 30_000);

  it("moves a cursor followed only by entries older than the window past them, once", async () => {
    const base = await frontier();
    await seed("bf-hidden-1", 40 * DAY);
    await seed("bf-hidden-2", 41 * DAY);
    const hidden = await frontier();

    const page = await readOutboxWindow(sql, { after: base, tier: 1, now: NOW, archive: ARCHIVE });
    expect(page.orderedItems).toEqual([]);
    expect(page.beyondWindow).toBe(true);
    expect(page.next).toBeUndefined();
    expect(page.highWaterMark).toBe(encodeOutboxCursor(hidden));

    const next = await readOutboxWindow(sql, {
      after: page.highWaterMark,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
    });
    expect(next.beyondWindow).toBeUndefined();
    expect(next.highWaterMark).toBe(page.highWaterMark);
  }, 30_000);

  it("still serves every in-window entry that follows older ones, then moves past the rest", async () => {
    const base = await frontier();
    await seed("bf-mixed-old-1", 40 * DAY);
    await seed("bf-mixed-new-1");
    await seed("bf-mixed-old-2", 40 * DAY);
    await seed("bf-mixed-new-2");
    await seed("bf-mixed-old-3", 40 * DAY);
    const last = await frontier();

    // Page by page at a limit of one, as a subscriber would read them.
    const served: (string | undefined)[] = [];
    let cursor = encodeOutboxCursor(base);
    for (let i = 0; i < 10; i++) {
      const page = await readOutboxWindow(sql, { after: cursor, tier: 1, now: NOW, limit: 1 });
      served.push(...ids(page));
      cursor = page.highWaterMark;
      if (page.next === undefined) break;
    }
    expect(served).toEqual([situationId("bf-mixed-new-1"), situationId("bf-mixed-new-2")]);
    expect(cursor).toBe(encodeOutboxCursor(last));
    const after = await readOutboxWindow(sql, { after: cursor, tier: 1, now: NOW });
    expect(after.beyondWindow).toBeUndefined();
  }, 30_000);

  it("reaches back to the archive's night when that is before the tier's floor", async () => {
    const base = await frontier();
    await seed("bf-since-archive", 26 * HOUR);
    await seed("bf-before-archive", 31 * HOUR);
    const archive = archiveBuiltAt(new Date(Date.parse(NOW) - 30 * HOUR).toISOString());

    // A Tier-0 floor is 24 hours back; the archive was built 30 hours back,
    // so what changed since lands live and nothing falls between the two.
    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 0,
      now: NOW,
      archive,
      limit: 500,
    });
    expect(ids(page)).toContain(situationId("bf-since-archive"));
    expect(ids(page)).not.toContain(situationId("bf-before-archive"));
    expect(page.archive).toEqual(archive);
  }, 30_000);

  it("reaches back for an archive no more than a night and a half", async () => {
    const base = await frontier();
    await seed("bf-within-reach", 59 * HOUR);
    await seed("bf-out-of-reach", 61 * HOUR);
    // An archive that stopped being built a week ago opens the journal no further.
    const stale = archiveBuiltAt(new Date(Date.parse(NOW) - 7 * DAY).toISOString());
    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 0,
      now: NOW,
      archive: stale,
      limit: 500,
    });
    expect(ids(page)).toContain(situationId("bf-within-reach"));
    expect(ids(page)).not.toContain(situationId("bf-out-of-reach"));
  }, 30_000);

  it("includes an entry exactly ON the floor (created_at == now - window, consistent with the >= scan)", async () => {
    const base = await frontier();
    // Exactly at the Tier-1 floor: now - 30 days.
    await seed("bf-on-floor", OUTBOX_WINDOW_TIER_1_SEC * 1000);

    const page = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(ids(page)).toContain(situationId("bf-on-floor"));
    // The boundary entry is served, not redirected.
    expect(page.beyondWindow).toBeUndefined();
  }, 30_000);

  it("does not break gap-freeness: a floored page keeps the composite-cursor ordering", async () => {
    const base = await frontier();
    await seed("bf-gap-1", 1 * HOUR);
    await seed("bf-gap-2", 2 * HOUR);

    const first = await readOutboxWindow(sql, { after: base, tier: 1, now: NOW, limit: 1 });
    expect(ids(first)).toEqual([situationId("bf-gap-1")]);
    const second = await readOutboxWindow(sql, {
      after: first.highWaterMark,
      tier: 1,
      now: NOW,
      limit: 1,
    });
    expect(ids(second)).toEqual([situationId("bf-gap-2")]);
  }, 30_000);
});

describe("readOutboxWindow — the archive redirect survives the retention prune", () => {
  it("still flags beyondWindow/archiveUrl for a stale-cursor Tier-1 peer after pruning", async () => {
    const base = await frontier();
    // A row in the SAFETY-MARGIN band: beyond the Tier-1 serve window (30d) so it
    // drives the archive redirect, but INSIDE the retention floor (30d + 7d) so
    // the prune must not delete it. Plus a deep-past row the prune removes — the
    // point of the unconditional margin is that pruning the deep past does not
    // silence the redirect, because the margin-band row keeps it alive.
    await seed("bf-margin-band", 33 * DAY);
    await seed("bf-deep-past", 50 * DAY);

    const before = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(before.beyondWindow).toBe(true);

    const pruned = await pruneOutbox(sql, { now: NOW });
    expect(pruned.deleted).toBeGreaterThanOrEqual(1);

    const survivors = await sql<{ record_id: string }[]>`
      SELECT record_id FROM conditions.federation_outbox
      WHERE record_id IN (${situationId("bf-margin-band")}, ${situationId("bf-deep-past")})`;
    const kept = survivors.map((r) => r.record_id);
    expect(kept).toContain(situationId("bf-margin-band"));
    expect(kept).not.toContain(situationId("bf-deep-past"));

    const after = await readOutboxWindow(sql, {
      after: base,
      tier: 1,
      now: NOW,
      archive: ARCHIVE,
      limit: 500,
    });
    expect(after.beyondWindow).toBe(true);
    expect(after.archive).toEqual(ARCHIVE);
  }, 30_000);
});

it("remembers a window gap after the very last old entry is pruned", async () => {
  const after = await frontier();
  await seed("only-pruned", 50 * DAY);
  const end = await frontier();
  await pruneOutbox(sql, { now: NOW });
  expect(
    await sql`SELECT 1 FROM conditions.federation_outbox WHERE record_id=${situationId("only-pruned")}`,
  ).toEqual([]);
  const query = { after, tier: 1 as const, now: NOW };
  const page = await readOutboxWindow(sql, query);
  expect(page).toMatchObject({
    beyondWindow: true,
    orderedItems: [],
    highWaterMark: encodeOutboxCursor(end),
  });
  expect(
    (await readOutboxWindow(sql, { ...query, after: page.highWaterMark })).beyondWindow,
  ).toBeUndefined();
});
