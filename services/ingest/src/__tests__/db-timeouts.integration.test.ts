import { productionRegistry } from "@openconditions/model-registry";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { underRole } from "../authority/role-sql.js";
import {
  maintainPartitions,
  maintainPartitionsAtBoot,
  maintainPartitionsHourly,
} from "../record-jobs.js";
import { testAuthority } from "./helpers/authority.js";
import { withHeldLock } from "./helpers/held-lock.js";

let db: TestDatabase;
let pools: ReturnType<typeof import("../db.js").openIngestDatabase>;
/** The maintenance pool as the jobs of the role write through it. */
let maintenance: postgres.Sql;
const registry = productionRegistry();
const NOW = new Date("2026-10-10T12:00:00Z");

beforeAll(async () => {
  db = await createTestDatabase();
  vi.stubEnv("DATABASE_URL", db.url);
  pools = (await import("../db.js")).openIngestDatabase();
  maintenance = underRole(pools.maintenanceSql, await testAuthority(db.sql));
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await Promise.all(Object.values(pools ?? {}).map((pool) => pool?.end()));
  await db?.close();
});

async function settings(sql: postgres.Sql) {
  const [row] = await sql<
    { statement: string; lock: string; idle: string; transaction: string }[]
  >`SELECT current_setting('statement_timeout') AS statement,
           current_setting('lock_timeout') AS lock,
           current_setting('idle_in_transaction_session_timeout') AS idle,
           current_setting('transaction_timeout', true) AS transaction`;
  return row;
}

function holdHistory(hold: () => Promise<void>) {
  return db.sql.begin(async (tx) => {
    await tx`LOCK TABLE conditions.observation IN ROW EXCLUSIVE MODE`;
    await hold();
  });
}

const partitionCount = async () =>
  (
    await db.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_inherits
       WHERE inhparent = 'conditions.observation'::regclass`
  )[0]!.n;

describe("the ingest pools", () => {
  it("open their connections with their own timeouts", async () => {
    expect(await settings(pools.sql)).toMatchObject({
      statement: "5min",
      lock: "1min",
      idle: "10min",
    });
    expect(pools.apiSql).toBeDefined();
    expect(await settings(pools.apiSql!)).toMatchObject({
      statement: "20s",
      lock: "5s",
      idle: "1min",
    });
    expect(await settings(pools.maintenanceSql)).toMatchObject({
      statement: "1h",
      lock: "5s",
      idle: "15min",
    });
    for (const pool of [pools.sql, pools.apiSql!, pools.maintenanceSql]) {
      const { transaction } = (await settings(pool))!;
      // Unset on a server that has the setting, absent on one before PostgreSQL 17.
      expect([null, "", "0"]).toContain(transaction);
    }
  });
});

it("the maintenance pool writes in a transaction held to the role, or not at all", async () => {
  await db.sql`CREATE TABLE conditions.pool_probe (n int)`;
  await expect(
    pools.maintenanceSql`INSERT INTO conditions.pool_probe VALUES (1)`.execute(),
  ).rejects.toMatchObject({ code: "25006" });
  await maintenance.begin((tx) => tx`INSERT INTO conditions.pool_probe VALUES (2)`);
  await db.sql`UPDATE conditions.ingest_role_lease SET expires_at = clock_timestamp()`;
  await expect(
    maintenance.begin((tx) => tx`INSERT INTO conditions.pool_probe VALUES (3)`),
  ).rejects.toThrow(/no longer holds the role/);
  expect([...(await db.sql`SELECT n FROM conditions.pool_probe`)]).toEqual([{ n: 2 }]);
  await testAuthority(db.sql);
});

describe("partition maintenance on the maintenance pool", () => {
  it("gives up on a held lock after its lock_timeout, and the hourly run leaves it for the next", async () => {
    const before = await partitionCount();
    await withHeldLock(holdHistory, async () => {
      await expect(maintainPartitions(maintenance, registry, NOW)).rejects.toMatchObject({
        code: "55P03",
      });
      await expect(maintainPartitionsHourly(maintenance, registry, NOW)).resolves.toBeUndefined();
      expect(await partitionCount()).toBe(before);
    });
  }, 60_000);

  it("is tried again at boot until the lock is free", async () => {
    await withHeldLock(holdHistory, async (release) => {
      const pauses: number[] = [];
      await maintainPartitionsAtBoot(
        maintenance,
        registry,
        () => NOW,
        async (ms) => {
          pauses.push(ms);
          await release();
        },
      );
      expect(pauses).toHaveLength(1);
    });
    expect(await partitionCount()).toBeGreaterThan(0);
  }, 60_000);
});
