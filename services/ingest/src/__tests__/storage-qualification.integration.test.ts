import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { largestPoll, readMeasured } from "../capacity/measured.js";
import { catalogueSources } from "../sources.js";
import { testPlan } from "./helpers/catalog.js";
import { FLOW, flowFeed, flowPoller, type Site } from "./helpers/flow-poll.js";
import { testStorage } from "./helpers/storage.js";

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
/** As with real feeds, every document holds a lane the reader cannot place. */
async function start() {
  const { sql } = db;
  const guard = await testStorage(sql);
  return flowPoller(sql, ["speeds"], undefined, { storage: guard });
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

it.each([
  {
    why: "an exceeded budget",
    capacity: { databaseBytes: 1e11, downloadPerDay: 1 },
    of: sites,
    error: "daily budget",
  },
  {
    why: "a document whose every record is refused",
    capacity: { databaseBytes: 1e11 },
    // No such latitude: the reader passes the site on, and the model refuses it.
    of: [{ ...sites[0]!, line: [[5, 152]] as [number, number][] }],
    error: "complete",
  },
])(
  "rolls back $why and refuses an automatic second trial",
  async ({ capacity, of, error }) => {
    const { sql } = db;
    await sql`UPDATE conditions.instance_state SET capacity=${sql.json(capacity)}`;
    const poll = await start();
    const result = await poll(at(1), of);
    expect(result.outcome).toBe("held");
    expect(result.error).toContain(error);
    expect((await poll(at(3), sites)).error).toContain("qualification failed");
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
    expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
  },
  30000,
);

it("qualifies and renews with a record it has to skip, also where nothing else is new", async () => {
  const { sql } = db;
  const poll = await start();
  const still = sites.map((site) => ({ ...site, measuredAt: at(0) }));
  expect(await poll(at(1), still)).toMatchObject({ outcome: "changed", rejected: 1 });
  expect((await facts())?.qualification?.state).toBe("qualified");

  const age = () =>
    sql`UPDATE conditions.storage_qualification SET measured_at=measured_at-interval '6 days'`;
  for (const n of [2, 3]) {
    await age();
    expect(await poll(at(n), still)).toMatchObject({ rejected: 1 });
    expect((await facts())?.qualification?.state).toBe("qualified");
  }
  // A new trial of the very same document writes nothing, and measured a whole publication.
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
  expect(await poll(at(5), still)).toMatchObject({ outcome: "changed", count: 0, rejected: 1 });
  expect((await facts())?.qualification).toMatchObject({ state: "qualified", generation: 2 });
}, 30000);

describe("a trial of readings that come too late for their history", () => {
  const history = ["speeds", "history"];
  const ago = (hours: number) => new Date(Date.now() - hours * 3600000).toISOString();
  const late = { ...sites[0]!, id: "late", measuredAt: ago(3) };
  const closed = () => db.sql`INSERT INTO conditions.observation_rollup_progress
    (period,finalized_before) VALUES ('hourly',date_trunc('hour',now())-interval '1 hour')`;

  it("qualifies without the ones it has to leave out, and counts them", async () => {
    const poll = await start();
    await closed();
    // The late station's own speed is refused. Its lane keeps no history.
    expect(await poll(at(1), [...sites, late], history)).toMatchObject({
      outcome: "changed",
      pastRollup: 1,
      rejected: 2,
    });
    expect((await facts())?.qualification?.state).toBe("qualified");
  }, 30000);

  it("qualifies although one station has reported nothing new for a year", async () => {
    const poll = await start();
    const stuck = { ...sites[0]!, id: "stuck", measuredAt: ago(400 * 24) };
    expect((await poll(at(1), [...sites, stuck], history)).outcome).toBe("changed");
    expect((await facts())?.qualification?.state).toBe("qualified");
  }, 30000);

  it("holds one of which nothing at all could be stored, then accepts a fresh decision", async () => {
    const { sql } = db;
    const poll = await start();
    await closed();
    // A station without lanes has its own speed alone.
    expect(await poll(at(1), [{ ...late, speedOnly: true }], history)).toMatchObject({
      outcome: "held",
      error: expect.stringContaining("complete"),
    });
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
    expect((await facts())?.qualification?.state).toBe("failed");
    await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
    expect((await poll(at(3), sites, history)).count).toBeGreaterThan(0);
    expect((await facts())?.qualification?.state).toBe("qualified");
  }, 30000);
});

it("does not take what an earlier release published for a publication of its own", async () => {
  const { sql } = db;
  const poll = await start();
  expect((await poll(at(1), sites)).outcome).toBe("changed");
  await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
  const refused = [{ ...sites[0]!, line: [[5, 152]] as [number, number][] }];
  expect(await poll(at(3), refused)).toMatchObject({
    outcome: "held",
    error: expect.stringContaining("complete"),
  });
  expect(await sql`SELECT 1 FROM conditions.feature WHERE tombstoned_at IS NULL`).toHaveLength(1);
  expect((await facts())?.qualification?.state).toBe("failed");
}, 30000);

it("reserves cumulative speed history when small additions never exceed the first mutation count", async () => {
  const { sql } = db;
  const poll = await start();
  const history = ["speeds", "history"];
  const stations = Array.from({ length: 14 }, (_, i) => ({ ...sites[0]!, id: `s${i}` }));
  expect((await poll(at(0), stations.slice(0, 10), history)).count).toBe(20);
  const first = (await facts())!.qualification!.sample!.growthBytes;
  expect(first).toBeGreaterThan(0);
  for (let i = 11; i <= 13; i++) {
    expect((await poll(at(i - 10), stations.slice(0, i), history)).count).toBeLessThan(20);
    expect((await facts())!.qualification!.sample!.growthBytes).toBe((first * i) / 10);
  }
  // Existing history fits beside the stage, but the next series does not.
  await sql`UPDATE conditions.instance_state SET capacity=jsonb_build_object('databaseBytes',pg_database_size(current_database())+${Math.floor(first * 1.35)}::bigint,'reserveBytes',1,'maintenanceBytes',1)`;
  expect((await poll(at(5), stations, history)).outcome).toBe("held");
  expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(13);
  await sql`UPDATE conditions.instance_state SET capacity='{"databaseBytes":100000000000}'`;
  expect((await poll(at(7), stations, history)).count).toBeGreaterThan(0);
  expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(14);
});
