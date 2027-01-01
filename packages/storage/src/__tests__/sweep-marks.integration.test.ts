import { productionRegistry } from "@openconditions/model-registry";
import postgres from "postgres";
import { beforeEach, expect, it } from "vitest";
import { sweepRecords } from "../sweep.js";
import { writeSnapshot } from "../write-records.js";
import { FETCHED_AT, offerDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

/** What a sweep says of a source whose records it ended, and what may bring them back. */
const registry = productionRegistry();
const T0 = "2026-10-01T10:00:05.000Z";
const LATER = "2026-10-01T12:00:00.000Z";
const write = { registry, instanceId: "test.local", now: T0, complete: true };
const EVENTS = "nl-ndw-events";
const PRICES = "de-parking";

let sql: postgres.Sql;
let dbUrl: string;
useStorageDatabase(registry, T0, (db) => {
  sql = db.sql;
  dbUrl = db.url;
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.source_status, conditions.source_endpoint CASCADE`;
});

const sweep = (client = sql) =>
  sweepRecords(client, { ...write, now: LATER, maxAgeSec: 3600, historyDays: 90 });

/** The polls of a source carry what is stored of it for an hour from this instant. */
const accepted = (source: string, at: string) => sql`
  INSERT INTO conditions.source_status
    (source, last_success_at, accepted_finished_at, accepted_cadence_sec,
     accepted_slowest_cadence_sec, accepted_freshness_window_sec)
  VALUES (${source}, ${at}, ${at}, 60, 60, 900)`;

const marks = async (source: string) =>
  (
    await sql`SELECT records_swept_at AS records, offers_swept_at AS offers
                FROM conditions.source_status WHERE source = ${source}`
  )[0];

const ends = async () =>
  (
    await sql<{ id: string; reason: string | null }[]>`
      SELECT source_record_id AS id, tombstone_reason AS reason
        FROM conditions.situation ORDER BY 1`
  ).map(({ id, reason }) => [id, reason]);

const expiring = (expiresAt: string) => ({ freshness: { fetchedAt: FETCHED_AT, expiresAt } });

it("marks the part of a source whose records no poll carries any more", async () => {
  await accepted(EVENTS, "2026-10-01T09:00:00Z");
  await accepted(PRICES, "2026-10-01T09:00:00Z");
  await writeSnapshot(sql, EVENTS, { situations: [situationDraft("old")] }, write);
  await writeSnapshot(sql, PRICES, { offers: [offerDraft("old")] }, write);
  expect(await sweep()).toMatchObject({ orphaned: 2 });
  expect(await marks(EVENTS)).toEqual({ records: new Date(LATER), offers: null });
  expect(await marks(PRICES)).toEqual({ records: null, offers: new Date(LATER) });
});

it("says nothing of a source whose records ended by their own deadline", async () => {
  await accepted(EVENTS, LATER);
  const situations = [situationDraft("own", expiring("2026-10-01T11:00:00Z"))];
  await writeSnapshot(sql, EVENTS, { situations }, write);
  expect(await sweep()).toMatchObject({ expired: 1, orphaned: 0 });
  expect(await marks(EVENTS)).toEqual({ records: null, offers: null });
});

it("waits for a poll that is renewing the records, and then leaves them", async () => {
  await accepted(EVENTS, "2026-10-01T09:00:00Z");
  await writeSnapshot(sql, EVENTS, { situations: [situationDraft("live")] }, write);
  const poll = await sql.reserve();
  const maintenance = postgres(dbUrl, { max: 1 });
  try {
    // An unchanged answer commits its status alone, without the source's lock.
    await poll`BEGIN`;
    await poll`UPDATE conditions.source_status SET accepted_finished_at = ${LATER}
                WHERE source = ${EVENTS}`;
    const swept = sweep(maintenance);
    await expect
      .poll(
        async () =>
          (
            await sql`SELECT 1 FROM pg_stat_activity
                       WHERE wait_event_type = 'Lock' AND query LIKE '%source_status%FOR NO KEY UPDATE%'
                         AND datname = current_database()`
          ).length,
        { timeout: 10_000 },
      )
      .toBe(1);
    await poll`COMMIT`;
    expect(await swept).toMatchObject({ orphaned: 0 });
  } finally {
    poll.release();
    await maintenance.end();
  }
  expect(await ends()).toEqual([["live", null]]);
  expect(await marks(EVENTS)).toEqual({ records: null, offers: null });
});

it("brings back what is read again, but for a record whose own deadline passed", async () => {
  await accepted(EVENTS, "2026-10-01T09:00:00Z");
  const situations = [
    situationDraft("standing"),
    situationDraft("over", expiring("2026-10-01T11:00:00Z")),
    situationDraft("current", expiring("2026-10-01T13:00:00Z")),
  ];
  await writeSnapshot(sql, EVENTS, { situations }, write);
  expect(await sweep()).toMatchObject({ expired: 1, orphaned: 2 });
  const again = { ...write, now: LATER, reread: true };
  const { counts } = await writeSnapshot(sql, EVENTS, { situations }, again);
  expect(counts.situation).toMatchObject({ restored: 2, unchanged: 1, withdrawn: 0 });
  expect(await ends()).toEqual([
    ["current", null],
    ["over", "expired"],
    ["standing", null],
  ]);
});
