import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import { writeSiteReadings } from "./helpers/flow-series.js";

const at = "2026-01-01T00:00:00.000Z";
const now = () => at;
let db: TestDatabase;
let sql: postgres.Sql;
let maintenance: postgres.Sql;
beforeAll(async () => {
  db = await createTestDatabase({ pool: { max: 2 } });
  sql = db.sql;
  // Scale down the maintenance pool's normal five-second wait.
  maintenance = postgres(db.url, { max: 1, connection: { lock_timeout: 200 } });
  await sql`INSERT INTO conditions.road_segment(segment_id,way_id,dir,geom,highway,ref,length_m,min_zoom,computed_at)
    VALUES ('1:f',1,'f',ST_GeomFromText('LINESTRING(5 52,5.01 52)',4326),'motorway','A1',685,5,${at}),
    ('2:f',2,'f',ST_GeomFromText('LINESTRING(5.01 52,5.02 52)',4326),'motorway','A1',685,5,${at})`;
  await writeSiteReadings(
    sql,
    "nl-ndw-flow",
    [
      {
        site: "one",
        at,
        speed: 30,
        geometry: {
          type: "LineString",
          coordinates: [
            [5, 52],
            [5.01, 52],
          ],
        },
      },
    ],
    at,
  );
}, 120_000);

afterAll(async () => {
  await maintenance?.end();
  await db?.close();
});

beforeEach(async () => {
  await sql`TRUNCATE conditions.segment_speed,conditions.segment_observation,conditions.sensor_segment,conditions.speed_coverage`;
  expect((await matchSensors(maintenance, now)).matched).toBe(1);
});

async function waitForLock(tx: postgres.TransactionSql, table: string, mode: string, ms = 0) {
  await vi.waitFor(
    async () => {
      const locks =
        await tx`SELECT 1 FROM pg_locks WHERE database=(SELECT oid FROM pg_database WHERE datname=current_database())
      AND relation=to_regclass(${"conditions." + table}) AND NOT granted AND mode=${mode}
      AND clock_timestamp()-waitstart >= ${ms} * interval '1 millisecond'`;
      expect(locks.length).toBeGreaterThan(0);
    },
    { interval: 20, timeout: 4000 },
  );
}

it("takes the refresh snapshot and clock only after the new bindings commit", async () => {
  let refresh!: ReturnType<typeof refreshSegmentSpeed>;
  let clock = at;
  const after = "2026-01-01T00:00:02.000Z";
  await sql.begin(async (tx) => {
    await tx`LOCK TABLE conditions.sensor_segment IN ACCESS EXCLUSIVE MODE`;
    await tx`UPDATE conditions.sensor_segment SET segment_id='2:f'`;
    refresh = refreshSegmentSpeed(sql, () => clock);
    await waitForLock(tx, "sensor_segment", "AccessShareLock");
    clock = after;
  });
  expect((await refresh).measured).toBe(1);
  expect(
    await sql`SELECT segment_id,published_at FROM conditions.segment_speed,conditions.segment_speed_publication
      WHERE NOT is_estimated`,
  ).toEqual([{ segment_id: "2:f", published_at: new Date(after) }]);
});

it("lets the graph swap wait out a slow refresh without extending other maintenance waits", async () => {
  let refresh!: ReturnType<typeof refreshSegmentSpeed>;
  let match!: Promise<unknown>;
  await sql.begin(async (tx) => {
    // Pause publication at its final step, while the refresh still owns the bindings.
    await tx`LOCK TABLE conditions.speed_coverage IN ACCESS EXCLUSIVE MODE`;
    refresh = refreshSegmentSpeed(sql, now);
    await waitForLock(tx, "speed_coverage", "RowExclusiveLock");
    match = matchSensors(maintenance, now).catch((err: unknown) => err);
    await waitForLock(tx, "sensor_segment", "AccessExclusiveLock", 300);
  });
  expect((await refresh).measured).toBe(1);
  expect(await match).toEqual({ matched: 1 });
  expect((await maintenance`SHOW lock_timeout`)[0]?.lock_timeout).toBe("200ms");
});

it("limits the diagnostic query without changing the pool's normal timeout", async () => {
  await sql`ALTER TABLE conditions.speed_coverage ADD CONSTRAINT diagnostic_budget CHECK
    (current_setting('statement_timeout')::interval > interval '0' AND current_setting('statement_timeout')::interval <= interval '10 seconds') NOT VALID`;
  try {
    expect((await refreshSegmentSpeed(sql, now)).measured).toBe(1);
    expect(await sql`SELECT source FROM conditions.speed_coverage`).toHaveLength(1);
  } finally {
    await sql`ALTER TABLE conditions.speed_coverage DROP CONSTRAINT diagnostic_budget`;
  }
});
