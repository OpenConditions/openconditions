import { switchAuthority } from "@openconditions/federation";
import type postgres from "postgres";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { closeAbandonedAttempts, guardEffects } from "../authority/permit.js";
import {
  pruneSourcePollAttempts,
  readSourceOperationalStatus,
  recordUnpolled,
  upsertSourceStatus,
} from "../pipeline/source-status.js";
import { openAttempt, recordPoll, testAuthority } from "./helpers/authority.js";
import { heardOf } from "./helpers/endpoint-account.js";
import { seedFlowSource } from "./helpers/flow-series.js";
import { useTestSql } from "./helpers/integration-sql.js";

let sql: postgres.Sql;

useTestSql(
  (client) => {
    sql = client;
  },
  { max: 3 },
);

beforeEach(async () => {
  await sql`TRUNCATE conditions.source_poll_attempt, conditions.source_status, conditions.source_endpoint,
            conditions.source_approval, conditions.ingest_role_lease, conditions.source_authority`;
});

describe("durable source operational status", () => {
  const success = { freshnessWindowSec: 900, outcome: "validated_unchanged" } as const;
  async function beginHandback() {
    const first = "local-a";
    const last = "local-b";
    const names = [first, last, "peer-only"];
    for (const id of [first, last]) {
      await seedFlowSource(sql, id);
      await recordPoll(sql, id, { ...success, outcome: "failed" });
    }
    await sql`INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, shown_origin, shown_generation, chosen_at, chosen_by)
        SELECT id, 'peer-only', 'peer', 'peer', 1, now(), 'test' FROM unnest(${names}::text[]) AS t(id)`;
    await switchAuthority(sql, {
      sourceId: "peer-only",
      origin: null,
      by: "test",
      now: new Date().toISOString(),
    });
    const waiting = () => sql`SELECT source_id FROM conditions.source_authority
        WHERE shown_origin = 'peer' AND shown_generation < generation`;
    return waiting;
  }

  it.each(["local-a", "local-b"])(
    "waits for all approved local acquisitions when %s finishes first",
    async (first) => {
      const last = first === "local-a" ? "local-b" : "local-a";
      const waiting = await beginHandback();
      await recordPoll(sql, first, success);
      expect(await waiting()).toHaveLength(3);
      await recordPoll(sql, last, { ...success, outcome: "partial", networkValidated: true });
      expect(await waiting()).toHaveLength(3);
      await recordPoll(sql, last, { ...success, heard: { parts: { offers: null } } });
      expect(await waiting()).toHaveLength(3);
      await recordPoll(sql, last, success);
      expect(await waiting()).toEqual([]);
    },
  );

  it.each(["paused", "unused"])(
    "keeps the previous origin until a %s alias resumes and answers",
    async (block) => {
      const waiting = await beginHandback();
      await sql`UPDATE conditions.source_approval SET blocked=${block} WHERE source_id='local-b'`;
      await recordPoll(sql, "local-a", success);
      expect(await waiting()).toHaveLength(3);
      await sql`UPDATE conditions.source_approval SET blocked=NULL WHERE source_id='local-b'`;
      await recordPoll(sql, "local-b", success);
      expect(await waiting()).toEqual([]);
    },
  );

  it("settles the group when the two local polls finish on overlapping transactions", async () => {
    const waiting = await beginHandback();
    const first = await openAttempt(sql, "local-a");
    const last = await openAttempt(sql, "local-b");
    const finish = async (tx: postgres.TransactionSql, permit: typeof first) => {
      const heard = heardOf(permit.sourceId);
      const terminal = await upsertSourceStatus(
        tx,
        permit.sourceId,
        { ...success, heard },
        permit.schedule,
      );
      await guardEffects(tx, permit, terminal);
    };
    let second: Promise<unknown> | undefined;
    try {
      await sql.begin(async (tx) => {
        await finish(tx, first);
        second = sql.begin((other) => finish(other, last));
        // A fresh statement after the wait must see the sibling acceptance.
        await vi.waitFor(
          async () => {
            const blocked = await tx`SELECT DISTINCT pid FROM pg_locks
              WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))`;
            expect(blocked).toHaveLength(1);
          },
          { timeout: 5000 },
        );
        expect(await waiting()).toHaveLength(3);
      });
    } finally {
      await second;
    }
    expect(await waiting()).toEqual([]);
  });

  it("records the payload hashes an attempt received, and none when it downloaded nothing", async () => {
    const hashes = ["a".repeat(64), "b".repeat(64)];
    await recordPoll(sql, "status-payloads", {
      attemptAt: "2026-09-11T10:00:00.000Z",
      freshnessWindowSec: 900,
      outcome: "partial",
      networkValidated: false,
      payloadHashes: hashes,
    });
    await recordPoll(sql, "status-payloads", {
      attemptAt: "2026-09-11T10:05:00.000Z",
      freshnessWindowSec: 900,
      outcome: "validated_unchanged",
      networkValidated: true,
    });
    const rows = await sql<{ payload_hashes: string[] | null }[]>`
      SELECT payload_hashes FROM conditions.source_poll_attempt
      WHERE source = 'status-payloads' ORDER BY attempted_at`;
    expect(rows.map((r) => r.payload_hashes)).toEqual([hashes, null]);
  });

  it("leaves what a source came to to the poll that a skipped tick met", async () => {
    const { owner } = await testAuthority(sql);
    const at = (minute: number) => `2026-09-11T10:${String(minute).padStart(2, "0")}:00.000Z`;
    const status = async () => (await readSourceOperationalStatus(sql)).get("status-overrun");
    const poll = (minute: number, outcome: "error" | "validated_unchanged") =>
      recordPoll(sql, "status-overrun", {
        attemptAt: at(minute),
        freshnessWindowSec: 900,
        outcome,
        networkValidated: outcome !== "error",
        ...(outcome === "error" ? { error: `timed out at ${minute}` } : {}),
      });
    const skip = (minute: number) =>
      recordUnpolled(sql, owner, "status-overrun", {
        attemptAt: at(minute),
        freshnessWindowSec: 900,
        outcome: "skipped_overlap",
      });

    // Each poll takes longer than the interval, so a tick passes before it ends.
    await skip(5);
    expect(await status()).toBeUndefined();
    await poll(0, "error");
    await skip(15);
    await poll(10, "error");
    expect(await status()).toMatchObject({
      lastOutcome: "failed",
      lastAttemptAt: at(10),
      consecutiveFailures: 2,
      lastError: "timed out at 10",
    });

    await skip(25);
    await poll(20, "validated_unchanged");
    expect(await status()).toMatchObject({
      lastOutcome: "validated_unchanged",
      lastNetworkSuccessAt: at(20),
      consecutiveFailures: 0,
    });
    expect((await status())?.lastError).toBeUndefined();
    const attempts = await sql<{ outcome: string }[]>`
      SELECT outcome FROM conditions.source_poll_attempt
       WHERE source = 'status-overrun' ORDER BY attempted_at`;
    expect(attempts.map((a) => a.outcome)).toEqual([
      "failed",
      "skipped_overlap",
      "failed",
      "skipped_overlap",
      "validated_unchanged",
      "skipped_overlap",
    ]);
  });

  it("says what a held feed waits for until its next poll", async () => {
    const { owner } = await testAuthority(sql);
    const at = (minute: number) => `2026-09-11T10:0${minute}:00.000Z`;
    const read = async () => (await readSourceOperationalStatus(sql)).get("status-held");
    await recordUnpolled(sql, owner, "status-held", {
      attemptAt: at(5),
      freshnessWindowSec: 900,
      outcome: "held",
      held: "budget",
      error: "held: selected WAL exceeds the daily budget",
    });
    expect(await read()).toMatchObject({
      lastOutcome: "held",
      heldReason: "budget",
      lastError: "held: selected WAL exceeds the daily budget",
    });
    // An attempt that ends late says nothing of the newer one.
    await recordPoll(sql, "status-held", {
      attemptAt: at(1),
      freshnessWindowSec: 900,
      outcome: "error",
      error: "late",
    });
    expect(await read()).toMatchObject({ lastOutcome: "held", heldReason: "budget" });
    await recordPoll(sql, "status-held", {
      attemptAt: at(7),
      freshnessWindowSec: 900,
      outcome: "validated_unchanged",
      networkValidated: true,
    });
    const after = await read();
    expect(after).toMatchObject({ lastOutcome: "validated_unchanged" });
    expect(after).not.toHaveProperty("heldReason");
  });

  it("keeps publication facts through failures and records a complete empty publication as zero", async () => {
    await recordPoll(sql, "status-stock", {
      attemptAt: "2026-09-11T11:00:00.000Z",
      freshnessWindowSec: 600,
      outcome: "changed",
      networkValidated: true,
      publication: {
        activeEvents: 4,
        rowCount: 4,
        inserted: 3,
        updated: 1,
        deleted: 2,
        rejected: 1,
      },
      durationMs: 80,
    });
    await recordPoll(sql, "status-stock", {
      attemptAt: "2026-09-11T11:01:00.000Z",
      freshnessWindowSec: 600,
      outcome: "failed",
      networkValidated: false,
      error: "bad token SECRET at https://example.test/feed?key=SECRET",
      durationMs: 15,
    });

    let status = (await readSourceOperationalStatus(sql)).get("status-stock");
    expect(status).toMatchObject({
      lastOutcome: "failed",
      activeEvents: 4,
      lastInserted: 3,
      lastUpdated: 1,
      lastDeleted: 2,
      lastRejected: 1,
      publicationRevision: 1,
      consecutiveFailures: 1,
    });
    expect(status?.lastError).not.toContain("SECRET");

    await recordPoll(sql, "status-stock", {
      attemptAt: "2026-09-11T11:02:00.000Z",
      freshnessWindowSec: 600,
      outcome: "complete_empty",
      networkValidated: true,
      publication: {
        activeEvents: 0,
        rowCount: 0,
        inserted: 0,
        updated: 0,
        deleted: 4,
        rejected: 0,
      },
      durationMs: 33,
    });
    status = (await readSourceOperationalStatus(sql)).get("status-stock");
    expect(status).toMatchObject({
      lastOutcome: "complete_empty",
      activeEvents: 0,
      publicationRevision: 2,
      consecutiveFailures: 0,
    });
  });

  it("does not let an older completion replace the latest attempt", async () => {
    await recordPoll(sql, "status-order", {
      attemptAt: "2026-09-11T12:05:00.000Z",
      freshnessWindowSec: 300,
      outcome: "failed",
      networkValidated: false,
      error: "new failure",
      durationMs: 4,
    });
    await recordPoll(sql, "status-order", {
      attemptAt: "2026-09-11T12:00:00.000Z",
      freshnessWindowSec: 300,
      outcome: "changed",
      networkValidated: true,
      publication: {
        activeEvents: 9,
        rowCount: 9,
        inserted: 9,
        updated: 0,
        deleted: 0,
        rejected: 0,
      },
      durationMs: 50,
    });

    const status = (await readSourceOperationalStatus(sql)).get("status-order");
    expect(status).toMatchObject({
      lastAttemptAt: "2026-09-11T12:05:00.000Z",
      lastOutcome: "failed",
      lastError: "new failure",
    });
    expect(status?.publicationRevision).toBe(1);
  });

  it("keeps a restart-safe seven-day attempt history", async () => {
    for (const [index, outcome] of ["changed", "failed", "complete_empty"].entries()) {
      await recordPoll(sql, "status-history", {
        attemptAt: `2026-09-11T11:0${index}:00.000Z`,
        freshnessWindowSec: 600,
        outcome: outcome as "changed" | "failed" | "complete_empty",
        networkValidated: outcome !== "failed",
      });
    }
    const rows = await sql<{ outcome: string; network_validated: boolean }[]>`
      SELECT outcome, network_validated
      FROM conditions.source_poll_attempt
      WHERE source = 'status-history'
      ORDER BY attempted_at
    `;
    expect(rows).toEqual([
      { outcome: "changed", network_validated: true },
      { outcome: "failed", network_validated: false },
      { outcome: "complete_empty", network_validated: true },
    ]);
  });

  it("prunes only expired history in bounded batches and never while publishing status", async () => {
    const now = "2026-09-11T12:00:00.000Z";
    for (let index = 0; index < 4; index++) {
      await recordPoll(sql, `old-${index}`, {
        attemptAt: "2026-08-01T12:00:00.000Z",
        freshnessWindowSec: 600,
        outcome: "failed",
      });
    }
    for (const [source, attemptAt] of [
      ["boundary", "2026-08-11T12:00:00.000Z"],
      ["recent", now],
    ]) {
      await recordPoll(sql, source!, {
        attemptAt,
        freshnessWindowSec: 600,
        outcome: "validated_unchanged",
      });
    }
    const count = async () =>
      Number((await sql`SELECT count(*) AS n FROM conditions.source_poll_attempt`)[0]!.n);
    expect(await count()).toBe(6); // status writes never perform retention
    expect(await pruneSourcePollAttempts(sql, { now, batchSize: 2 })).toEqual({ deleted: 2 });
    expect(await count()).toBe(4);
    expect(await pruneSourcePollAttempts(sql, { now, batchSize: 2 })).toEqual({ deleted: 2 });
    expect(await pruneSourcePollAttempts(sql, { now, batchSize: 2 })).toEqual({ deleted: 0 });
    expect(
      (await sql`SELECT source FROM conditions.source_poll_attempt ORDER BY source`).map(
        (row) => row.source,
      ),
    ).toEqual(["boundary", "recent"]);
    expect((await readSourceOperationalStatus(sql)).size).toBe(6);
  });

  it("rolls back publication status and its poll fact with the caller's transaction", async () => {
    const permit = await openAttempt(sql, "rolled-back");
    await expect(
      sql.begin(async (tx) => {
        const terminal = await upsertSourceStatus(tx, "rolled-back", {
          freshnessWindowSec: 600,
          outcome: "changed",
          networkValidated: true,
          publication: {
            wrote: [],
            activeEvents: 1,
            rowCount: 1,
            inserted: 1,
            updated: 0,
            deleted: 0,
            rejected: 0,
          },
        });
        await guardEffects(tx, permit, terminal);
        throw new Error("publication failed");
      }),
    ).rejects.toThrow("publication failed");
    expect(await sql`SELECT source FROM conditions.source_status`).toHaveLength(0);
    expect([...(await sql`SELECT outcome FROM conditions.source_poll_attempt`)]).toEqual([
      { outcome: "running" },
    ]);
  });

  it("closes the attempts a stopped process left running, and none of a live one's", async () => {
    const at = "2026-10-01T10:00:00.000Z";
    const abandoned = await openAttempt(sql, "nl-ndw-events", at);
    const worker = await openAttempt(sql, "nl-ndw-flow", at, {}, "heavy");
    // The primary was replaced; the heavy role goes on.
    await sql`UPDATE conditions.ingest_role_lease SET incarnation = 2 WHERE role = 'primary'`;
    const next = await openAttempt(sql, "nl-ndw-events", at);
    expect(await closeAbandonedAttempts(sql)).toBe(1);
    expect(await closeAbandonedAttempts(sql)).toBe(0);
    const rows = await sql<{ id: string; outcome: string; finished: boolean }[]>`
      SELECT id, outcome, finished_at IS NOT NULL AS finished
        FROM conditions.source_poll_attempt ORDER BY id`;
    expect([...rows]).toEqual([
      { id: String(abandoned.attemptId), outcome: "superseded", finished: true },
      { id: String(worker.attemptId), outcome: "running", finished: false },
      { id: String(next.attemptId), outcome: "running", finished: false },
    ]);
  });
});

describe("upsertSourceStatus — the unchanged/304 write path", () => {
  it("advances last_success_at and clears last_error on an unchanged (304) success", async () => {
    await recordPoll(sql, "upsert-src", {
      freshnessWindowSec: 120,
      outcome: "error",
      error: "boom",
    });
    let row = await sql<{ last_error: string | null; last_success_at: Date | null }[]>`
      SELECT last_error, last_success_at FROM conditions.source_status WHERE source = 'upsert-src'`;
    expect(row[0]!.last_error).toBe("boom");
    expect(row[0]!.last_success_at).toBeNull();

    // Simulates the 304/unchanged early-return path in runSource: a success
    // with no row-count recomputation.
    await recordPoll(sql, "upsert-src", {
      freshnessWindowSec: 120,
      outcome: "validated_unchanged",
    });

    row = await sql<{ last_error: string | null; last_success_at: Date | null }[]>`
      SELECT last_error, last_success_at FROM conditions.source_status WHERE source = 'upsert-src'`;
    expect(row[0]!.last_error).toBeNull();
    expect(row[0]!.last_success_at).not.toBeNull();
  }, 30_000);

  it("keeps the prior last_row_count when an unchanged answer counts nothing", async () => {
    await recordPoll(sql, "upsert-rowcount", {
      freshnessWindowSec: 60,
      outcome: "changed",
      networkValidated: true,
      publication: {
        activeEvents: 42,
        rowCount: 42,
        inserted: 42,
        updated: 0,
        deleted: 0,
        rejected: 0,
      },
    });
    await recordPoll(sql, "upsert-rowcount", {
      freshnessWindowSec: 60,
      outcome: "validated_unchanged",
    });

    const row = await sql<{ last_row_count: number | null }[]>`
      SELECT last_row_count FROM conditions.source_status WHERE source = 'upsert-rowcount'`;
    expect(row[0]!.last_row_count).toBe(42);
  }, 30_000);
});

it("keeps a retained part on the cadence that confirmed it when another part slows down", async () => {
  const source = "parts";
  const confirm = (at: string, cadenceSec: number, parts: { readings?: null; records?: null }) =>
    recordPoll(
      sql,
      source,
      {
        attemptAt: at,
        freshnessWindowSec: 900,
        outcome: "validated_unchanged",
        networkValidated: true,
        heard: { parts },
      },
      { cadenceSec, slowestCadenceSec: cadenceSec },
    );
  const at = "2026-09-11T10:00:00.000Z";
  await confirm(at, 120, {});
  const evidence = async () =>
    (
      await sql`SELECT readings_until,records_until,offers_until FROM conditions.source_evidence WHERE source=${source}`
    )[0]!;
  const before = await evidence();
  await confirm("2026-09-11T10:05:00.000Z", 3600, { readings: null, records: null });
  const after = await evidence();
  expect(after["readings_until"]).toEqual(before["readings_until"]);
  expect(after["records_until"]).toEqual(before["records_until"]);
  expect(after["offers_until"]).not.toEqual(before["offers_until"]);
});

it("renews the source by what its poll came to, not by how many records it left out", async () => {
  const source = "incomplete-part";
  const at = "2026-09-11T10:00:00.000Z";
  await recordPoll(
    sql,
    source,
    {
      attemptAt: at,
      freshnessWindowSec: 900,
      outcome: "validated_unchanged",
      heard: { parts: {} },
    },
    { cadenceSec: 120, slowestCadenceSec: 120 },
  );
  const [before] =
    await sql`SELECT records_until, records_until = polled_at + interval '1 hour' AS fresh
    FROM conditions.source_evidence WHERE source=${source}`;
  expect(before?.fresh).toBe(true);
  const publish = async (attemptAt: string, outcome: "partial" | "changed", rejected: number) => {
    await recordPoll(
      sql,
      source,
      {
        attemptAt,
        freshnessWindowSec: 7200,
        outcome,
        networkValidated: true,
        heard: { parts: {} },
        publication: {
          activeEvents: 1,
          rowCount: 1,
          inserted: 1,
          updated: 0,
          deleted: 0,
          rejected,
        },
      },
      { cadenceSec: 1200, slowestCadenceSec: 1200 },
    );
    const [row] = await sql<{ records: Date; deadline: Date }[]>`
      SELECT records_until AS records, freshness_deadline AS deadline
        FROM conditions.source_evidence JOIN conditions.source_status USING (source)
       WHERE source = ${source}`;
    return row!;
  };
  const partial = await publish("2026-09-11T10:05:00.000Z", "partial", 0);
  expect(partial.records).toEqual(before!.records_until);
  expect(partial.deadline).toEqual(new Date("2026-09-11T10:15:00.000Z"));
  const dirty = await publish("2026-09-11T10:10:00.000Z", "changed", 3);
  expect(dirty.records.getTime()).toBeGreaterThan(partial.records.getTime());
  // Fresh by the same acceptance, and for no longer than its records are served.
  expect(dirty.deadline).toEqual(new Date("2026-09-11T11:10:00.000Z"));
});

it("is fresh by its last success while no poll of it was ever accepted", async () => {
  // Japan's rolling index never lists all there is: every poll of it closes as partial.
  const source = "rolling-index";
  for (const minute of ["00", "10"]) {
    await recordPoll(sql, source, {
      attemptAt: `2026-09-11T10:${minute}:00.000Z`,
      freshnessWindowSec: 900,
      outcome: "partial",
      networkValidated: true,
    });
    const [row] = await sql`
      SELECT freshness_deadline, polled_at
        FROM conditions.source_status JOIN conditions.source_evidence USING (source)
       WHERE source = ${source}`;
    expect(row).toEqual({
      freshness_deadline: new Date(Date.parse(`2026-09-11T10:${minute}:00.000Z`) + 900_000),
      polled_at: null,
    });
  }
});
