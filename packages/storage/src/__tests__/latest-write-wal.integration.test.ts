import { runMigrations } from "@openconditions/core/server";
import { productionRegistry } from "@openconditions/model-registry";
import { assertPostgisProfile, ensurePostgis, postgisProfile } from "@openconditions/test-database";
import postgres from "postgres";
import type { StartedTestContainer } from "testcontainers";
import { afterAll, beforeAll, expect, it } from "vitest";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { publishSources } from "../publication.js";
import { writeObservationsIn } from "../write-observations.js";
import type { Rejection } from "../write-records.js";
import { startBenchmarkPostgis } from "./benchmark-postgis.integration.js";
import { lookupDrafts } from "./latest-lookup-fixture.js";
import { cycleTime, indices, start } from "./ndw-benchmark.js";

const registry = productionRegistry();
const SOURCE = "nl-ndw-flow";
/** A hundred sites, each with its speed and volume and ten channels. */
const READINGS = 1200;

/**
 * The bytes of log one reading may leave. They count what is written, not how
 * fast: the same polls leave the same bytes to within one percent on every
 * machine and on PostgreSQL 16, 18 and 19 (1,077 to 1,088 when this was set), so
 * the room left is for that alone: one more hash in every reading is too much. A
 * change that needs more has to say why, and raise the limit with it.
 */
const LIMIT = {
  /** Every reading new: its row in place, and the history of those that have one. */
  changed: 1110,
  /** The first poll after a checkpoint, which logs every page it touches whole. */
  afterCheckpoint: 1600,
  /** The publisher sends the same readings again: nothing of them is written. */
  repeated: 40,
};

let container: StartedTestContainer;
let sql: postgres.Sql;

beforeAll(async () => {
  const profile = postgisProfile();
  container = await startBenchmarkPostgis(profile, 256, "autovacuum=off");
  const url = `postgres://bench:bench@${container.getHost()}:${container.getMappedPort(5432)}/bench`;
  sql = postgres(url, { max: 1, onnotice: () => {} });
  await assertPostgisProfile(sql, profile, {
    fixture: "latest-write-wal",
    containerId: container.getId(),
  });
  await ensurePostgis(url);
  await runMigrations(url);
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date(start),
  });
}, 180_000);

afterAll(async () => {
  await sql?.end({ timeout: 5 });
  await container?.stop();
}, 30_000);

/** One poll at `now`, of every reading as the publisher stated it at `cycle`: each with a new time and value. */
async function poll(cycle: number, now = cycle): Promise<void> {
  const rejected: Rejection[] = [];
  const drafts = lookupDrafts(READINGS, cycle, { indices }).map((draft, i) => {
    const result = draft["result"] as { type: string; value: number };
    const changed = result.type === "quantity" ? result.value + ((i + cycle) % 7) : result.value;
    return { ...draft, result: { ...result, value: changed } };
  });
  const ctx = {
    registry,
    instanceId: "bench.local",
    complete: true,
    now: new Date(cycleTime(now)).toISOString(),
  };
  const { latest, history } = await publishSources(sql, [SOURCE], (publication) =>
    writeObservationsIn(publication, SOURCE, drafts, ctx, rejected),
  );
  expect(rejected).toEqual([]);
  expect(latest).toBe(cycle === now ? READINGS : 0);
  // Every poll must keep one historical speed per site, except for an exact replay.
  expect(history).toBe(cycle === now ? READINGS / indices.length : 0);
}

/** The bytes of log a reading leaves in `work`; the server is this test's own, so nothing else is in them. */
async function logged(work: () => Promise<void>): Promise<number> {
  const [before] = await sql`SELECT pg_current_wal_insert_lsn()::text AS lsn`;
  await work();
  const [after] = await sql`
    SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), ${before!["lsn"]}::pg_lsn)::float8 AS bytes`;
  return after!["bytes"] / READINGS;
}

/** What an update has to leave alone: the stored templates, and every index. */
async function layout() {
  await sql`SELECT pg_stat_force_next_flush()`;
  await sql`SELECT pg_stat_clear_snapshot()`;
  const [row] = await sql<{ updates: number; hot: number; toast: number }[]>`
    SELECT s.n_tup_upd::int AS updates, s.n_tup_hot_upd::int AS hot,
           pg_total_relation_size(c.reltoastrelid)::int AS toast
      FROM pg_stat_user_tables s JOIN pg_class c ON c.oid = s.relid
     WHERE s.relid = 'conditions.observation_latest'::regclass`;
  return row!;
}

it("writes no more of a poll of latest readings than its limit", async () => {
  await poll(0);
  // Without autovacuum nothing else does, and the first plans would be those of an empty table.
  await sql`ANALYZE conditions.observation_latest`;
  await poll(1);
  const before = await layout();
  await sql`CHECKPOINT`;
  const first = await logged(() => poll(2));
  const next: number[] = [];
  for (const cycle of [3, 4, 5, 6]) next.push(await logged(() => poll(cycle)));
  const after = await layout();
  const repeated = await logged(() => poll(6, 7));
  console.info("LATEST_WRITE_WAL", JSON.stringify({ first, next, repeated, before, after }));

  expect(first).toBeLessThan(LIMIT.afterCheckpoint);
  for (const bytes of next) expect(bytes).toBeLessThan(LIMIT.changed);
  expect(repeated).toBeLessThan(LIMIT.repeated);
  expect(after.updates - before.updates).toBe(5 * READINGS);
  // Each beside the row it replaces, no index touched, and no template written again.
  expect(after.hot - before.hot).toBe(5 * READINGS);
  expect(after.toast).toBe(before.toast);
}, 120_000);
