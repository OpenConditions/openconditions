import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, expect, it } from "vitest";
import { roomReader, StorageGuard } from "../capacity/guard.js";
import { largestPoll, readMeasured } from "../capacity/measured.js";
import { catalogueSources } from "../sources.js";
import { testAuthority } from "./helpers/authority.js";
import { testPlan } from "./helpers/catalog.js";
import { FLOW, flowFeed, flowPoller, type Site } from "./helpers/flow-poll.js";

let db: TestDatabase;
const sites: Site[] = [{ id: "s", line: [[5, 52]], lanes: [{ key: "l1", speed: 64, count: 2 }] }];
const at = (n: number) => new Date(Date.now() - (10 - n) * 60_000).toISOString();
beforeEach(async () => {
  db = await createTestDatabase({ pool: { max: 5 } });
  const { sql } = db;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(productionRegistry()),
    now: new Date(),
  });
  await syncSources(sql, catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] }));
  await sql`INSERT INTO conditions.instance_state (revision,capacity) VALUES (1,'{"databaseBytes":100000000000}') ON CONFLICT(id) DO UPDATE SET capacity=excluded.capacity`;
});
afterEach(() => db.close());
async function start(missingGeometry = false) {
  const { sql } = db;
  const { owner } = await testAuthority(sql);
  const guard = new StorageGuard(
    roomReader(sql, () => ({}), { raw: process.cwd() }),
    undefined,
    { sql, owner: () => owner },
  );
  await guard.look();
  return flowPoller(sql, ["speeds"], undefined, { storage: guard, missingGeometry });
}
const facts = async () => (await readMeasured(db.sql, [FLOW])).feeds.get(FLOW);

it("holds an approved high-volume feed without a database budget, then qualifies with one complete cold poll", async () => {
  const { sql } = db;
  const poll = await start();
  await sql`UPDATE conditions.instance_state SET capacity='{}'`;
  expect((await poll(at(0), sites)).outcome).toBe("held");
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  expect((await poll(at(2), sites)).count).toBeGreaterThan(0);
  expect((await facts())?.qualification).toMatchObject({
    state: "qualified",
    sample: { bytes: expect.any(Number), wal: expect.any(Number) },
  });
  expect(await largestPoll(sql, FLOW)).toBeGreaterThan(0);
  expect((await poll(at(4), sites)).count).toBeGreaterThan(0);
  await sql`INSERT INTO conditions.observation_rollup_progress (period,finalized_before)
    VALUES ('hourly',now()-interval '2 days')`;
  expect((await poll(at(6), sites)).outcome).toBe("held");
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("holds an already qualified feed when a new budget cannot be verified", async () => {
  const { sql } = db;
  const poll = await start();
  expect((await poll(at(0), sites)).count).toBeGreaterThan(0);
  await sql`UPDATE conditions.storage_qualification SET sample=sample-'cpuMs'-'peakMemoryBytes'`;
  for (const [limit, reason] of [
    ["cpuMsPerDay", "CPU"],
    ["peakMemoryBytes", "memory"],
    ["deviceWritesPerDay", "device factor"],
    ["databaseWritesPerDay", "WAL"],
  ] as const) {
    await sql`UPDATE conditions.instance_state SET capacity=jsonb_build_object('databaseBytes',100000000000,${limit}::text,1)`;
    expect((await poll(at(2), sites)).error).toContain(reason);
  }
  await sql`INSERT INTO conditions.federation_grant
    (audience,source_id,selection,selection_hash,since_version,rights_digest,epoch,issued_at,expires_at)
    VALUES ('peer.example.org',${FLOW},'{}','h',0,'r',gen_random_uuid(),now(),now()+interval '1 day')`;
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000,"peerEgressPerDay":100}'`;
  // Replication is metered on delivery. A grant alone costs no bytes.
  expect((await poll(at(3), sites)).outcome).not.toBe("held");
  expect(await sql`SELECT 1 FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("does not spend its trial when the declared peak cannot fit", async () => {
  const { sql } = db;
  const poll = await start();
  await sql`UPDATE conditions.instance_state SET capacity=jsonb_build_object('databaseBytes',pg_database_size(current_database())+1000000,'reserveBytes',1,'maintenanceBytes',1)`;
  expect((await poll(at(1), sites)).outcome).toBe("held");
  expect(await sql`SELECT 1 FROM conditions.storage_qualification`).toHaveLength(0);
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  expect((await poll(at(2), sites)).count).toBeGreaterThan(0);
}, 30000);

it("does not turn a failed trial or stale evidence into continuous polling after restart", async () => {
  const { sql } = db;
  const poll = await start();
  await poll(at(0), []);
  const again = await start();
  expect((await again(at(2), sites)).outcome).toBe("held");
  expect((await facts())?.qualification?.state).toBe("failed");
  expect((await again(at(4), sites, ["speeds", "history"])).count).toBeGreaterThan(0);
  await sql`UPDATE conditions.storage_qualification SET measured_at=now()-interval '8 days'`;
  expect((await again(at(6), sites, ["speeds", "history"])).outcome).toBe("held");
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("rolls back a rejected row or an exceeded budget and refuses an automatic second trial", async () => {
  for (const rejected of [true, false]) {
    const { sql } = db;
    if (!rejected)
      await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000,"downloadPerDay":1}'`;
    const poll = await start(rejected);
    const outputs = rejected ? ["speeds"] : ["speeds", "history"];
    const result = await poll(at(1), sites, outputs);
    expect(result.outcome).toBe("held");
    expect(result.error).toContain(rejected ? "complete" : "daily budget");
    expect((await poll(at(3), sites, outputs)).error).toContain("qualification failed");
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
    expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
  }
}, 30000);
