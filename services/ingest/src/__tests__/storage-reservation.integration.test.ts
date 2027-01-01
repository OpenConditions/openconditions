import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { NoRoom, type RoomReader, StorageGuard } from "../capacity/guard.js";
import { jobCheckpoint } from "../capacity/jobs.js";
import { testAuthority } from "./helpers/authority.js";

let db: TestDatabase;
beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
});
afterEach(() => db.close());
const mib = 2 ** 20;
const room: RoomReader = async () => ({ database: { free: 300 * mib, reserve: 100 * mib } });
async function guard(role: "primary" | "heavy", read = room) {
  const { owner } = await testAuthority(db.sql, role);
  return new StorageGuard(read, undefined, { sql: db.sql, owner: () => owner });
}

it("serializes two roles, retains a live claim over restart and reclaims only an abandoned claim", async () => {
  const primary = await guard("primary");
  const heavy = await guard("heavy");
  await Promise.all([primary.look(), heavy.look()]);
  const both = await Promise.allSettled(
    [primary, heavy].map((g) => g.admit("readings", "database", 150 * mib)),
  );
  expect(both.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const winner = both[0]?.status === "fulfilled" ? "primary" : "heavy";
  const restarted = await guard(winner === "primary" ? "heavy" : "primary");
  await expect(restarted.admit("readings", "database", 150 * mib)).rejects.toThrow(NoRoom);
  const urgent = await restarted.admit("events", "database", 60 * mib);
  await db.sql`UPDATE conditions.ingest_role_lease SET incarnation=incarnation+1 WHERE role=${winner}`;
  const again = await restarted.admit("readings", "database", 130 * mib);
  await expect(restarted.admit("readings", "database", 15 * mib)).rejects.toThrow(NoRoom);
  await again!.release();
  await urgent!.release();
  expect(await db.sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
});

it("holds bulk work across a stalled rollup and restart without taking the safety reserve", async () => {
  let stalled = false;
  const read: RoomReader = async () => ({
    database: { free: 300 * mib, reserve: 100 * mib, rollupLagSec: stalled ? 86401 : 0 },
  });
  const primary = await guard("primary", read);
  const heavy = await guard("heavy", read);
  const first = await primary.admit("bulk", "database", 150 * mib);
  stalled = true;
  await expect(first!.resize(155 * mib)).rejects.toThrow("rollups");
  await expect(heavy.admit("bulk", "database", 10 * mib)).rejects.toThrow("rollups");
  const restart = await guard("heavy", read);
  const safety = await restart.admit("events", "database", 80 * mib);
  await expect(heavy.admit("events", "database", 21 * mib)).rejects.toThrow(NoRoom);
  await safety!.release();
  await first!.release();
  stalled = false;
  const second = await restart.admit("bulk", "database", 150 * mib);
  await second!.release();
}, 30000);

it("fails closed on missing telemetry and protects work writing in an open transaction", async () => {
  let readable = true;
  const primary = await guard("primary", async () => (readable ? room() : { database: null }));
  const claim = await primary.admit("readings", "database", 150 * mib);
  readable = false;
  await expect(claim!.resize(151 * mib)).rejects.toThrow(NoRoom);
  const other = await guard("heavy");
  await db.sql.begin(async (tx) => {
    await claim!.hold(tx);
    await db.sql`UPDATE conditions.ingest_role_lease SET released_at=now() WHERE role='primary'`;
    await expect(other.admit("readings", "database", 150 * mib)).rejects.toThrow(NoRoom);
  });
  const next = await other.admit("readings", "database", 150 * mib);
  await expect(claim!.resize(1)).rejects.toThrow(NoRoom);
  await claim!.release();
  await other.look();
  expect(other.places()[0]?.free).toBe(150 * mib);
  await next!.release();
});

it("keeps a stalled derivation's bytes pinned but refuses another batch after lease loss", async () => {
  const { sql } = db;
  await sql`INSERT INTO conditions.instance_state(revision,capacity) VALUES(1,'{"databaseBytes":10000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
  const primary = await guard("primary");
  const heavy = await guard("heavy");
  const claim = await primary.admit("rebuild", "database", 144 * mib);
  const check = jobCheckpoint(claim!, await testAuthority(sql), () => 32 * mib);
  try {
    await sql.begin("isolation level repeatable read", async (tx) => {
      await check(tx);
      await sql`UPDATE conditions.ingest_role_lease SET released_at=now() WHERE role='primary'`;
      await expect(heavy.admit("bulk", "database", 100 * mib)).rejects.toThrow(NoRoom);
      const urgent = await heavy.admit("events", "database", 80 * mib);
      await urgent!.release();
      await expect(check(tx)).rejects.toThrow(NoRoom);
    });
  } finally {
    await claim!.release();
  }
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
});
