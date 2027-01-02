/**
 * The journal's epoch against a real database: when a boot keeps the epoch,
 * when it starts a new one (and what that empties and resets), that two
 * callers start one, and how long the fence holds back committed entries
 * while another session's write transaction is open.
 */
import { sealInstanceId } from "@openconditions/core/server";
import { publishSources, tombstoneRecords } from "@openconditions/storage";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  advanceJournalSeenXid,
  ensureJournalEpoch,
  readFenceHolder,
  readJournalLag,
} from "../journal.js";
import { readOutbox } from "../outbox.js";
import {
  incidentDraft,
  journalSize,
  situationId,
  startDatabase,
  writeCtx,
  writeOwn,
} from "./record-fixtures.integration.js";

let db: Awaited<ReturnType<typeof startDatabase>>;
let migrated: JournalState | undefined;
let sql: postgres.Sql;

const NOW = "2026-10-01T10:10:00.000Z";

interface JournalState {
  epoch: string;
  seen_xid: string;
  timeline_id: number | null;
}

async function journal(): Promise<JournalState | undefined> {
  const [row] = await sql<JournalState[]>`
    SELECT epoch::text AS epoch, seen_xid::text AS seen_xid, timeline_id
      FROM conditions.federation_journal`;
  return row;
}

async function identity(): Promise<{
  database_oid: string | null;
  system_identifier: string | null;
}> {
  const [row] = await sql<{ database_oid: string | null; system_identifier: string | null }[]>`
    SELECT database_oid::text AS database_oid, system_identifier::text AS system_identifier
      FROM conditions.federation_journal`;
  return row!;
}

/** One journal entry, so a new epoch has something to undo. */
async function journalSomething(local: string): Promise<void> {
  await writeOwn(sql, incidentDraft(local));
}

/** Burns a transaction id, as any write elsewhere does. */
async function burnXid(): Promise<void> {
  await sql`SELECT pg_current_xact_id()`;
}

beforeAll(async () => {
  db = await startDatabase();
  sql = db.sql;
  migrated = await journal();
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.federation_outbox,
    conditions.source_publication CASCADE`;
  // Each test starts from a settled journal of its own.
  await ensureJournalEpoch(sql, { now: NOW });
});

describe("ensureJournalEpoch", () => {
  it("finds the row the migration adopted the journal with", () => {
    expect(migrated?.epoch).toMatch(/^[0-9a-f-]{36}$/);
    expect(BigInt(migrated!.seen_xid)).toBeGreaterThan(0n);
  });

  it("keeps the epoch and the journal, and notes how far the ids got", async () => {
    await journalSomething("keep");
    const before = await journal();
    await burnXid();
    const lines: string[] = [];
    const kept = await ensureJournalEpoch(sql, { now: NOW, log: (line) => lines.push(line) });
    expect(kept).toEqual({ epoch: before!.epoch, started: false });
    expect(lines).toEqual([]);
    const after = await journal();
    expect(BigInt(after!.seen_xid)).toBeGreaterThan(BigInt(before!.seen_xid));
    expect(await journalSize(sql)).toBe(1);
  });

  it("starts a new epoch when the stored transaction id is ahead of the database", async () => {
    await journalSomething("ids-back");
    const before = await journal();
    await sql`UPDATE conditions.federation_journal SET seen_xid = '900000000000'::xid8`;
    const lines: string[] = [];
    const started = await ensureJournalEpoch(sql, { now: NOW, log: (line) => lines.push(line) });
    expect(started).toMatchObject({ started: true, reason: "transaction-ids-went-back" });
    expect(started.epoch).not.toBe(before!.epoch);
    expect(lines).toEqual([`journal epoch ${started.epoch} started: transaction-ids-went-back`]);
    expect(await journalSize(sql)).toBe(0);
    const after = await journal();
    expect(after!.epoch).toBe(started.epoch);
    expect(BigInt(after!.seen_xid)).toBeLessThan(900000000000n);
  });

  it("starts a new epoch when a journal entry is ahead of the database", async () => {
    await journalSomething("entry-ahead");
    await sql`
      INSERT INTO conditions.federation_outbox
        (source_id, version, ordinal, position, operation, record_class, record_id, kind, domain,
         revision, before, after, snapshot, txid)
      VALUES ('some-source', 1, 1, 1, 'update', 'situation', ${situationId("ahead")}, 'incident',
              'roads', 1, '{}', '{}', ${sql.json({ id: situationId("ahead") })}, '900000000000'::xid8)`;
    const started = await ensureJournalEpoch(sql, { now: NOW });
    expect(started).toMatchObject({ started: true, reason: "transaction-ids-went-back" });
    expect(await journalSize(sql)).toBe(0);
  });

  it("starts each source's own epoch anew, its versions going on and its events forgotten", async () => {
    await writeOwn(sql, incidentDraft("a"));
    await writeOwn(sql, incidentDraft("b"));
    const read = async () =>
      (
        await sql`SELECT epoch::text AS epoch, version::int AS version, event_floor::int AS event_floor
        FROM conditions.source_publication WHERE source_id = 'nl-ndw-events'`
      )[0] as {
        epoch: string;
        version: number;
        event_floor: number;
      };
    const before = await read();
    await ensureJournalEpoch(sql, { now: NOW });
    expect(await read()).toEqual(before);
    await sql`DELETE FROM conditions.federation_journal`;
    await ensureJournalEpoch(sql, { now: NOW });
    const after = await read();
    expect(after.epoch).not.toBe(before.epoch);
    expect(after).toMatchObject({ version: before.version, event_floor: before.version });
  });

  it("waits for a writer and carries nothing over of what it wrote, ends and erasures included", async () => {
    await writeOwn(sql, incidentDraft("pending"));
    await writeOwn(sql, incidentDraft("ended"));
    await sql`DELETE FROM conditions.federation_journal`;
    let reset: ReturnType<typeof ensureJournalEpoch> | undefined;
    await publishSources(sql, ["nl-ndw-events"], async (publication) => {
      for (const [local, reason] of [
        ["ended", "withdrawn"],
        ["pending", "rights_revoked"],
      ] as const) {
        await tombstoneRecords(
          publication,
          "nl-ndw-events",
          "situation",
          [situationId(local)],
          reason,
          writeCtx(),
        );
      }
      reset = ensureJournalEpoch(sql, { now: NOW });
      await expect
        .poll(async () => {
          const [row] = await publication.tx`
          SELECT EXISTS (SELECT FROM pg_locks WHERE relation = 'conditions.source_publication'::regclass
            AND mode = 'ExclusiveLock' AND NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))) AS waiting`;
          return row?.waiting;
        })
        .toBe(true);
    });
    expect(await reset).toMatchObject({ started: true, reason: "requested" });
    // Whoever read the former history keeps nothing of it, so there is nothing to take back.
    expect(await sql`SELECT 1 FROM conditions.federation_outbox`).toEqual([]);
    expect(await sql`SELECT 1 FROM conditions.federation_erasure`).toEqual([]);
  });

  it("starts a new epoch when the operator deleted the row", async () => {
    await journalSomething("requested");
    await sql`DELETE FROM conditions.federation_journal`;
    const started = await ensureJournalEpoch(sql, { now: NOW });
    expect(started).toMatchObject({ started: true, reason: "requested" });
    expect((await journal())?.epoch).toBe(started.epoch);
    expect(await journalSize(sql)).toBe(0);
  });

  it("reads the timeline and starts a new epoch when it changed", async () => {
    const [row] = await sql<{ timeline_id: number }[]>`
      SELECT timeline_id FROM pg_control_checkpoint()`;
    if (!row) throw new Error("expected timeline_id row");
    const timeline = row.timeline_id;
    expect((await journal())!.timeline_id).toBe(timeline);

    await journalSomething("timeline");
    await sql`UPDATE conditions.federation_journal SET timeline_id = ${timeline + 1}`;
    const started = await ensureJournalEpoch(sql, { now: NOW });
    expect(started).toMatchObject({ started: true, reason: "timeline-changed" });
    expect((await journal())!.timeline_id).toBe(timeline);
    expect(await journalSize(sql)).toBe(0);
  });

  it("stores the database's OID and the cluster's system identifier", async () => {
    const [current] = await sql<{ oid: string; system_identifier: string }[]>`
      SELECT (SELECT oid::bigint::text FROM pg_database WHERE datname = current_database()) AS oid,
             (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier`;
    expect(await identity()).toEqual({
      database_oid: current!.oid,
      system_identifier: current!.system_identifier,
    });
  });

  it("starts a new epoch once a restore was noted, though the database is the one it was", async () => {
    await journalSomething("rolled-back");
    const before = await journal();
    await sealInstanceId(sql, "rolled-back.example.org");
    // Rolled back in place, its ids, its timeline and its name are as they were.
    await sql`SELECT conditions.after_restore('snapshot', now())`;
    await expect(readJournalLag(sql, NOW)).rejects.toThrow(/has no row/);
    const started = await ensureJournalEpoch(sql, { now: NOW });
    expect(started).toMatchObject({ started: true, reason: "requested" });
    expect(started.epoch).not.toBe(before!.epoch);
    expect(await journalSize(sql)).toBe(0);
    await sql`DELETE FROM conditions.instance_recovery`;
    await sql`DELETE FROM conditions.instance_identity`;
  });

  it("starts a new epoch when the database's OID differs from the stored one", async () => {
    await journalSomething("oid");
    const before = await journal();
    const stored = await identity();
    const lines: string[] = [];
    const started = await ensureJournalEpoch(sql, {
      now: NOW,
      log: (line) => lines.push(line),
      identity: {
        databaseOid: String(Number(stored.database_oid) + 1),
        systemIdentifier: stored.system_identifier,
      },
    });
    expect(started).toMatchObject({ started: true, reason: "database-replaced" });
    expect(started.epoch).not.toBe(before!.epoch);
    expect(lines).toEqual([`journal epoch ${started.epoch} started: database-replaced`]);
    expect(await journalSize(sql)).toBe(0);
    expect((await identity()).database_oid).toBe(String(Number(stored.database_oid) + 1));
  });

  it("starts a new epoch when the cluster's system identifier differs from the stored one", async () => {
    await journalSomething("cluster");
    const stored = await identity();
    const started = await ensureJournalEpoch(sql, {
      now: NOW,
      identity: { databaseOid: stored.database_oid, systemIdentifier: "7000000000000000001" },
    });
    expect(started).toMatchObject({ started: true, reason: "database-replaced" });
    expect((await identity()).system_identifier).toBe("7000000000000000001");
    expect(await journalSize(sql)).toBe(0);
  });

  it("fills in an identity not stored yet without a new epoch, and keeps the epoch when it is unchanged", async () => {
    await journalSomething("identity-filled");
    const stored = await identity();
    const before = await journal();
    await sql`UPDATE conditions.federation_journal SET database_oid = NULL, system_identifier = NULL`;
    const filled = await ensureJournalEpoch(sql, { now: NOW });
    expect(filled).toEqual({ epoch: before!.epoch, started: false });
    expect(await identity()).toEqual(stored);

    const kept = await ensureJournalEpoch(sql, { now: NOW });
    expect(kept).toEqual({ epoch: before!.epoch, started: false });
    // A value that cannot be read now is compared with nothing.
    const unread = await ensureJournalEpoch(sql, {
      now: NOW,
      identity: { databaseOid: stored.database_oid, systemIdentifier: null },
    });
    expect(unread).toEqual({ epoch: before!.epoch, started: false });
    expect(await identity()).toEqual(stored);
    expect(await journalSize(sql)).toBe(1);
  });

  it("goes on without the timeline under a role that may not read it", async () => {
    await sql.unsafe(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'oc_limited') THEN
          CREATE ROLE oc_limited LOGIN PASSWORD 'oc_limited';
        END IF;
      END $$`);
    const allowed = async () =>
      (
        await sql<{ allowed: boolean }[]>`
          SELECT has_function_privilege('oc_limited', 'pg_control_checkpoint()', 'EXECUTE')
            AS allowed`
      )[0]!.allowed;
    // Any role may read it by default; an operator may have revoked that.
    expect(await allowed()).toBe(true);
    await sql`REVOKE EXECUTE ON FUNCTION pg_control_checkpoint() FROM PUBLIC`;
    await sql`GRANT USAGE ON SCHEMA conditions TO oc_limited`;
    await sql`GRANT SELECT, UPDATE ON conditions.federation_journal TO oc_limited`;
    await sql`GRANT SELECT ON conditions.federation_outbox TO oc_limited`;
    expect(await allowed()).toBe(false);

    await sql`UPDATE conditions.federation_journal SET timeline_id = 4242`;
    const { host, port } = sql.options;
    const limited = postgres({
      host: host[0],
      port: port[0],
      database: "conditions_test",
      username: "oc_limited",
      password: "oc_limited",
      max: 1,
      onnotice: () => {},
    });
    try {
      const kept = await ensureJournalEpoch(limited, { now: NOW });
      expect(kept.started).toBe(false);
      expect((await journal())!.timeline_id).toBe(4242);
    } finally {
      await limited.end();
      await sql`GRANT EXECUTE ON FUNCTION pg_control_checkpoint() TO PUBLIC`;
      await sql`UPDATE conditions.federation_journal SET timeline_id = NULL`;
    }
  });

  it("starts one epoch for two callers at once", async () => {
    await sql`DELETE FROM conditions.federation_journal`;
    const results = await Promise.all([
      ensureJournalEpoch(sql, { now: NOW }),
      ensureJournalEpoch(sql, { now: NOW }),
    ]);
    expect(results.filter((r) => r.started)).toHaveLength(1);
    expect(results[0]!.epoch).toBe(results[1]!.epoch);
    expect((await journal())!.epoch).toBe(results[0]!.epoch);
  });
});

describe("advanceJournalSeenXid", () => {
  it("moves the stored id forward, and never back", async () => {
    const before = await journal();
    await burnXid();
    await advanceJournalSeenXid(sql);
    const advanced = await journal();
    expect(BigInt(advanced!.seen_xid)).toBeGreaterThan(BigInt(before!.seen_xid));

    await sql`UPDATE conditions.federation_journal SET seen_xid = '900000000000'::xid8`;
    await advanceJournalSeenXid(sql);
    expect((await journal())!.seen_xid).toBe("900000000000");
    await sql`UPDATE conditions.federation_journal SET seen_xid = ${advanced!.seen_xid}::xid8`;
  });
});

describe("readJournalLag", () => {
  it("reports how long an open write transaction holds committed entries back", async () => {
    const epoch = (await journal())!.epoch;
    expect(await readJournalLag(sql, NOW)).toEqual({ epoch, heldSince: null, lagSec: 0 });

    const holder = await sql.reserve();
    try {
      await holder`SET application_name = 'journal-lag-holder'`;
      await holder`BEGIN`;
      // A write, so the transaction has an id the fence waits for.
      await holder`SELECT pg_current_xact_id()`;
      await writeOwn(sql, incidentDraft("held-back"));

      const [row] = await sql<{ created_at: Date }[]>`
        SELECT created_at FROM conditions.federation_outbox
         WHERE record_id = ${situationId("held-back")}`;
      if (!row) throw new Error("expected outbox row");
      const createdAt = row.created_at;
      const later = new Date(createdAt.getTime() + 90_000).toISOString();
      const lag = await readJournalLag(sql, later);
      expect(lag).toEqual({ epoch, heldSince: createdAt.toISOString(), lagSec: 90 });
      const page = await readOutbox(sql, {});
      expect(page.orderedItems).toEqual([]);

      const fence = await readFenceHolder(sql);
      expect(fence?.applicationName).toBe("journal-lag-holder");
      expect(fence?.xactStart).not.toBeNull();
    } finally {
      await holder`ROLLBACK`;
      holder.release();
    }

    expect(await readJournalLag(sql, NOW)).toEqual({ epoch, heldSince: null, lagSec: 0 });
    const served = await readOutbox(sql, {});
    expect(served.orderedItems.map((e) => ("recordId" in e ? e.recordId : null))).toEqual([
      situationId("held-back"),
    ]);
  });
});
