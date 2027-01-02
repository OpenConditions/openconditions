import type { CatalogFeed } from "@openconditions/ingest-framework";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { estimateCapacity, overCapacity } from "../capacity/estimate.js";
import { largestPoll, readMeasured } from "../capacity/measured.js";
import { trialLimits, workingSet } from "../capacity/sizing.js";
import { counters } from "../capacity/telemetry.js";
import { laneLayout } from "../importers/lanes.js";
import { catalogueSources } from "../sources.js";
import { approveFeed } from "./helpers/authority.js";
import { testFeed, testPlan } from "./helpers/catalog.js";
import { FLOW, flowFeed, flowPoller, type Site, SMALL_POLL } from "./helpers/flow-poll.js";
import { testStorage } from "./helpers/storage.js";

/** What the cgroup counts, where a test says so; otherwise what it really does. */
const cgroup = vi.hoisted(() => ({ reads: [] as { us: number; peakMemoryBytes: number }[] }));
vi.mock("../capacity/telemetry.js", async (original) => {
  const real = await original<typeof import("../capacity/telemetry.js")>();
  return {
    ...real,
    counters: async () =>
      cgroup.reads.length > 1 ? cgroup.reads.shift() : (cgroup.reads[0] ?? real.counters()),
  };
});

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
afterEach(() => {
  cgroup.reads = [];
  return db.close();
});
/** As with real feeds, every document holds a lane the reader cannot place. */
async function start(limits?: typeof SMALL_POLL) {
  const { sql } = db;
  const guard = await testStorage(sql);
  return flowPoller(sql, ["speeds"], undefined, { storage: guard, ...(limits ? { limits } : {}) });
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
  expect((await largestPoll(sql, FLOW)).bytes).toBeGreaterThan(0);
  expect((await poll(at(4), sites)).count).toBeGreaterThan(0);
  await sql`INSERT INTO conditions.observation_rollup_progress (period,finalized_before)
    VALUES ('hourly',now()-interval '2 days')`;
  expect((await poll(at(6), sites)).outcome).toBe("held");
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("holds a measured feed where a new limit cannot be checked or what it took does not fit", async () => {
  const { sql } = db;
  const poll = await start();
  expect((await poll(at(0), sites)).count).toBeGreaterThan(0);
  const counted = (await counters()).us !== undefined;
  for (const [limit, reason] of [
    ["cpuMsPerDay", counted ? "of CPU time" : "cannot read the CPU counter"],
    ["peakMemoryBytes", counted ? "peak memory" : "cannot read the memory peak"],
    ["deviceWritesPerDay", "no device factor is declared"],
    ["databaseWritesPerDay", "of database writes, and the limit is 1 B"],
  ] as const) {
    await sql`UPDATE conditions.instance_state SET capacity=jsonb_build_object('databaseBytes',100000000000,${limit}::text,1)`;
    const again = await start();
    expect((await again(at(2), sites)).error).toContain(reason);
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

it("repeats a trial without a measurement later, by itself and after a restart", async () => {
  const { sql } = db;
  const poll = await start();
  await poll(at(0), []);
  expect((await facts())?.qualification).toMatchObject({ state: "failed", failures: 1 });
  const again = await start();
  expect((await again(at(2), sites)).outcome).toBe("held");
  await sql`UPDATE conditions.storage_qualification SET retry_at=now()`;
  expect((await again(at(3), sites)).count).toBeGreaterThan(0);
  expect((await facts())?.qualification?.state).toBe("qualified");
  // Other outputs are another measurement, and an old one is as good as a new one.
  expect((await again(at(4), sites, ["speeds", "history"])).count).toBeGreaterThan(0);
  await sql`UPDATE conditions.storage_qualification SET measured_at=now()-interval '80 days'`;
  expect((await again(at(6), sites, ["speeds", "history"])).outcome).toBe("changed");
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("rolls back what does not fit a limit and asks for nothing more until it does", async () => {
  const { sql } = db;
  const limit = (downloadPerDay: number) =>
    sql`UPDATE conditions.instance_state SET capacity=${sql.json({ databaseBytes: 1e11, downloadPerDay })}`;
  await limit(1);
  const poll = await start();
  const result = await poll(at(1), sites);
  expect(result.outcome).toBe("held");
  expect(result.error).toContain("more than the limit of 1 B. Raise the limit");
  expect((await facts())?.qualification?.state).toBe("over_limit");
  expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
  expect((await (await start())(at(3), sites)).error).toContain("its trial measured");
  await limit(1e9);
  expect((await (await start())(at(5), sites)).count).toBeGreaterThan(0);
  expect((await facts())?.qualification?.state).toBe("qualified");
  expect(await sql`SELECT * FROM conditions.storage_reservation`).toHaveLength(0);
}, 30000);

it("leaves its own working space out of what a trial is measured against, and nobody else's", async () => {
  const { sql } = db;
  const poll = await start();
  const stations = Array.from({ length: 1500 }, (_, i) => ({
    ...sites[0]!,
    id: `s${i}`,
    speedOnly: true,
  }));
  // The space one trial holds while it runs, and what the speeds of so many stations grow to.
  const held = workingSet(trialLimits(flowFeed()).bytes).total;
  const history = 1500 * 1024 * ((49 * 3600) / 60 + 35 * 24);
  expect(history).toBeGreaterThan(held);
  const room = (bytes: number) => sql`
    UPDATE conditions.instance_state SET capacity = jsonb_build_object('reserveBytes', 1,
      'maintenanceBytes', 1, 'databaseBytes', pg_database_size(current_database()) + ${Math.ceil(bytes)}::bigint)`;

  const other = history / 2;
  await sql`INSERT INTO conditions.storage_reservation (id, role, incarnation, holder, volume, bytes)
    SELECT gen_random_uuid(), role, incarnation, holder, 'database', ${Math.ceil(other)}::bigint
      FROM conditions.ingest_role_lease WHERE role = 'primary'`;
  await room(held + other + 1e8);
  await poll(at(0), stations, ["speeds", "history"]);
  const { state, overLimit } = (await facts())!.qualification!;
  expect(state).toBe("over_limit");
  expect(overLimit!.needs! / (other + history)).toBeCloseTo(1, 1);

  await sql`DELETE FROM conditions.storage_reservation`;
  await sql`DELETE FROM conditions.storage_qualification`;
  // Room for the trial, or for the history it leads to, and not for both together.
  await room(history + 5e8);
  expect((await poll(at(2), stations, ["speeds", "history"])).outcome).toBe("changed");
  expect((await facts())?.qualification?.state).toBe("qualified");
}, 60_000);

describe("a trial beside a memory limit", () => {
  const limit = (capacity: object = { peakMemoryBytes: 4e9 }) =>
    db.sql`UPDATE conditions.instance_state SET capacity=${db.sql.json({ databaseBytes: 1e11, ...capacity })}`;
  /** One poll of a process whose peak stands at `before`, and at `after` once it is done. */
  const at5 = async (n: number, before: number, after = before) => {
    const poll = await start();
    // Read before it is admitted, as it begins, and at its end.
    cgroup.reads = [before, before, after].map((peak, i) => ({
      us: 1e6 + i,
      peakMemoryBytes: peak,
    }));
    return poll(at(n), sites);
  };

  it("does not answer for a peak that something else left before it", async () => {
    await limit();
    expect((await at5(0, 5e9)).outcome).toBe("changed");
    const { state, sample } = (await facts())!.qualification!;
    expect(state).toBe("qualified");
    expect(sample).not.toHaveProperty("peakMemoryBytes");
    expect((await at5(3, 5e8)).outcome).toBe("changed");
  }, 30000);

  it("stops at a peak it raised itself, and keeps that", async () => {
    await limit();
    expect((await at5(0, 1e9, 5e9)).error).toContain("its trial measured 5.0 GB of peak memory");
    expect((await facts())!.qualification).toMatchObject({
      state: "over_limit",
      sample: { peakMemoryBytes: 5e9 },
      overLimit: { needs: 5e9, own: 5e9 },
    });
    expect((await at5(3, 5e8)).error).toContain("its trial measured");
    await limit({ peakMemoryBytes: 6e9 });
    expect((await at5(6, 5e8)).outcome).toBe("changed");
  }, 30000);

  it("adds what the other process takes now to the peak it raised, and nothing of before a restart", async () => {
    const { sql } = db;
    await limit();
    const peak = (role: string, days: number, bytes: number) => sql`
      INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated, role, poll_work)
      VALUES (${FLOW}, now() - make_interval(days => ${days}), 'changed', true, ${role}, ${sql.json({ peakMemoryBytes: bytes })})`;
    await peak("heavy", 3, 9e9);
    await peak("primary", 2, 9e9);
    await peak("heavy", 0, 2e9);
    expect((await at5(0, 1e9, 1.5e9)).outcome).toBe("changed");
    await sql`DELETE FROM conditions.storage_qualification`;
    expect((await at5(3, 1e9, 3e9)).error).toMatch(
      /everything else that makes 5.0 GB.*or move the feed to the heavy process$/,
    );
  }, 30000);

  it("counts the CPU time of its own poll, not what the process used before", async () => {
    await limit({ cpuMsPerDay: 86_400_000 });
    const poll = await start();
    cgroup.reads = [9e9, 9e9, 9e9 + 5000].map((us) => ({ us, peakMemoryBytes: 1 }));
    expect((await poll(at(0), sites)).outcome).toBe("changed");
    expect((await facts())!.qualification!.sample!.cpuMs).toBe(5);
  }, 30000);
});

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
    for (const n of [2, 3]) {
      expect((await poll(at(n), [...sites, late], history)).outcome).toBe("changed");
      expect((await facts())?.qualification?.state).toBe("qualified");
    }
  }, 30000);

  it("qualifies although one station has reported nothing new for a year", async () => {
    const poll = await start();
    const stuck = { ...sites[0]!, id: "stuck", measuredAt: ago(400 * 24) };
    expect((await poll(at(1), [...sites, stuck], history)).outcome).toBe("changed");
    expect((await facts())?.qualification?.state).toBe("qualified");
  }, 30000);

  it("is repeated later where nothing at all went into the history, or at once after a resume", async () => {
    const { sql } = db;
    const poll = await start();
    await closed();
    // A station without lanes has its own speed alone.
    expect(await poll(at(1), [{ ...late, speedOnly: true }], history)).toMatchObject({
      outcome: "changed",
      pastRollup: 1,
    });
    // It is published as its series' latest, and has measured no history.
    expect(await sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(1);
    expect((await facts())?.qualification).toMatchObject({ state: "failed", failures: 1 });
    expect((await poll(at(2), sites, history)).error).toContain("ended without a measurement");
    await sql`UPDATE conditions.source_approval SET generation=generation+1 WHERE source_id=${FLOW}`;
    expect((await poll(at(3), sites, history)).count).toBeGreaterThan(0);
    expect((await facts())?.qualification?.state).toBe("qualified");
  }, 30000);
});

it("does not take what stands from before for a publication of its own", async () => {
  const { sql } = db;
  const poll = await start();
  expect((await poll(at(1), sites)).outcome).toBe("changed");
  // No such latitude: the reader passes the site on, and the model refuses it. Other
  // outputs need another measurement.
  const refused = [{ ...sites[0]!, line: [[5, 152]] as [number, number][] }];
  expect((await poll(at(3), refused, ["speeds", "history"])).count).toBe(0);
  expect(await sql`SELECT 1 FROM conditions.feature WHERE tombstoned_at IS NULL`).toHaveLength(1);
  expect((await facts())?.qualification).toMatchObject({ state: "failed", failures: 1 });
}, 30000);

it("reserves for a day what a refused poll took, and for a week what any other did", async () => {
  const { sql } = db;
  const took = (outcome: string, hoursAgo: number, bytes: number) => sql`
    INSERT INTO conditions.source_poll_attempt (source, attempted_at, outcome, network_validated, requests, received_bytes)
    VALUES (${FLOW}, now() - make_interval(hours => ${hoursAgo}), ${outcome}, true, 1, ${bytes})`;
  await took("changed", 100, 1000);
  await took("held", 25, 4e8);
  expect((await largestPoll(sql, FLOW)).bytes).toBe(1000);
  await took("held", 23, 3e8);
  expect((await largestPoll(sql, FLOW)).bytes).toBe(3e8);
});

describe("a history that builds up", () => {
  const history = ["speeds", "history"];
  const stations = (n: number, from = 0): Site[] =>
    Array.from({ length: n }, (_, i) => ({ ...sites[0]!, id: `s${from + i}`, speedOnly: true }));
  /** What the trial allows for one station: 49 hours of samples and five weeks of summaries. */
  const STATION = 1024 * ((49 * 3600) / 60 + 35 * 24);
  const size = async () =>
    Number((await db.sql`SELECT pg_database_size(current_database()) AS bytes`)[0]!["bytes"]);
  const limit = (databaseBytes: number) =>
    db.sql`UPDATE conditions.instance_state SET capacity = ${db.sql.json({
      databaseBytes: Math.ceil(databaseBytes),
      reserveBytes: 1,
      maintenanceBytes: 1,
    })}`;
  /** As days of polls leave them: rows of a planned kilobyte, from one share of what the stations come to up to another. */
  async function build(from: number, to: number) {
    const { sql } = db;
    const filler = sql`(SELECT string_agg(md5(g || '/' || random()), '') FROM generate_series(1, 26) g)`;
    await sql`
      INSERT INTO conditions.observation (descriptor_id, series_id, retention_days, phenomenon_start,
        issued_at, fetched_at, recorded_at, temporality, aggregation, value_num, extra)
      SELECT o.descriptor_id, l.series_id, 1, date_trunc('hour', now()) - make_interval(secs => 30 * t),
             o.issued_at, now(), now(), o.temporality, o.aggregation, 1, jsonb_build_object('filler', ${filler})
        FROM conditions.observation_latest l
        JOIN LATERAL (SELECT * FROM conditions.observation x WHERE x.series_id = l.series_id LIMIT 1) o ON true
        CROSS JOIN generate_series(${2880 * from}::int, ${2880 * to - 1}::int) t`;
    await sql`
      INSERT INTO conditions.observation_rollup_hourly
        (series_id, hour_utc, min, max, mean, sample_count, location_hash)
      SELECT l.series_id, date_trunc('hour', now()) - make_interval(hours => t), 1, 1, 1, 60, ${filler}
        FROM conditions.observation_latest l
        CROSS JOIN generate_series(${840 * from}::int, ${840 * to - 1}::int) t`;
    await sql`ANALYZE`;
    await sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
      VALUES ('hourly', date_trunc('hour', now()) - interval '6 hours') ON CONFLICT DO NOTHING`;
    // The log of this and of autovacuum after it is none that a poll has to have room for.
    await sql`UPDATE conditions.source_poll_attempt SET wal_bytes = NULL`;
  }
  const beside = async (databaseBytes: number, adds: CatalogFeed[]) => {
    const feed = flowFeed(history, SMALL_POLL);
    const measured = await readMeasured(db.sql, [FLOW]);
    const now = new Map([[FLOW, feed]]);
    const ctx = {
      registry: productionRegistry(),
      lanes: laneLayout(2048),
      hourlyDays: 35,
      capacity: { databaseBytes: Math.ceil(databaseBytes), reserveBytes: 1, maintenanceBytes: 1 },
    };
    const before = estimateCapacity([feed], now, measured, ctx);
    return overCapacity(estimateCapacity([feed, ...adds], now, measured, ctx), before);
  };

  it("goes on under a limit that holds all of it, and lets a small feed in beside it", async () => {
    const poll = await start(SMALL_POLL);
    const sites = stations(20);
    expect((await poll(at(0), sites, history)).outcome).toBe("changed");
    const empty = await size();
    // Room for the whole history and the work of a few small polls, and not for two histories.
    const fits = empty + 20 * STATION * 1.2 + 5e6;
    await limit(fits);
    const small = [testFeed({ id: "lu-small-events" })];
    expect(await beside(fits, small)).toEqual([]);
    for (const [n, from, to] of [
      [2, 0, 0.5],
      [4, 0.5, 1],
    ] as const) {
      await build(from, to);
      expect(await size()).toBeGreaterThan(empty + to * 20 * STATION * 0.8);
      expect((await poll(at(n), sites, history)).error).toBeUndefined();
      expect(await beside(fits, small)).toEqual([]);
    }
    // It is the room really left that stops a poll, and gives it back.
    await limit(await size());
    expect(await poll(at(6), sites, history)).toMatchObject({ held: { reason: "no_room" } });
    await limit(fits);
    expect((await poll(at(8), sites, history)).error).toBeUndefined();
  }, 60_000);

  it("weighs at a trial what every feed is still to grow by, and not what is there", async () => {
    const { sql } = db;
    const poll = await start(SMALL_POLL);
    const other = { ...flowFeed(history), id: "nl-other-flow" };
    const feeds = [flowFeed(), other];
    await syncSources(sql, catalogueSources({ ...testPlan([]).catalog, feeds }));
    await approveFeed(sql, other);
    expect((await poll(at(0), stations(10), history)).outcome).toBe("changed");
    // These stations are the other feed's from now on.
    await sql`UPDATE conditions.observation_latest SET source_id = ${other.id}`;
    const empty = await size();
    // Hours without a row have their tables all the same, which says little at any real size.
    const { sample, hour } = (await readMeasured(sql, [])).history;
    const trial = async (n: number, room: number) => {
      await sql`DELETE FROM conditions.storage_qualification`;
      await limit(empty + room * STATION);
      await poll(at(n), stations(5, 100), history);
      return { ...(await facts())?.qualification };
    };
    const { state, overLimit } = await trial(2, 12);
    expect(state).toBe("over_limit");
    expect((overLimit!.needs! - empty + sample + hour) / STATION).toBeCloseTo(15, 0);
    expect(overLimit!.own! / STATION).toBeCloseTo(5, 1);
    expect((await trial(4, 17)).state).toBe("qualified");
    // The reserve and the maintenance are shares of a limit that declares neither.
    const declare = (databaseBytes: number) =>
      sql`UPDATE conditions.instance_state SET capacity = ${sql.json({ databaseBytes })}`;
    await sql`DELETE FROM conditions.storage_qualification`;
    await declare(Math.ceil((empty + 8 * STATION) / 0.85));
    const { error } = await poll(at(5), stations(5, 100), history);
    expect(error).toContain("more than the limit of");
    const { needs } = (await facts())!.qualification!.overLimit!;
    await declare(needs!);
    expect((await poll(at(6), stations(5, 100), history)).error).toBeUndefined();
    // Nothing more is needed once most of it has come, and nothing less.
    await build(0, 1);
    expect((await trial(7, 17)).state).toBe("qualified");
    expect((await trial(8, 12)).state).not.toBe("qualified");
  }, 60_000);

  it("reads the series of the other feeds once for the ticks of one that stands still", async () => {
    const other = { ...flowFeed(history), id: "nl-other-flow" };
    const feeds = [flowFeed(), other];
    await syncSources(db.sql, catalogueSources({ ...testPlan([]).catalog, feeds }));
    await approveFeed(db.sql, other);
    let scans = 0;
    const sql = postgres(db.url, {
      max: 5,
      onnotice: () => {},
      debug: (_connection, query) => {
        if (query.includes("count(retention_days)")) scans++;
      },
    });
    try {
      const poll = flowPoller(sql, ["speeds"], undefined, {
        storage: await testStorage(sql),
        limits: SMALL_POLL,
      });
      expect((await poll(at(0), stations(10), history)).outcome).toBe("changed");
      await sql`UPDATE conditions.observation_latest SET source_id = ${other.id}`;
      await sql`DELETE FROM conditions.storage_qualification`;
      const empty = await size();
      await limit(empty + 12 * STATION);
      expect((await poll(at(1), stations(5, 100), history)).outcome).toBe("held");
      expect((await facts())?.qualification?.state).toBe("over_limit");
      scans = 0;
      for (const n of [2, 3, 4]) {
        expect((await poll(at(n), stations(5, 100), history)).outcome).toBe("held");
      }
      expect(scans).toBe(1);
      // What the operator changes shows at the next tick all the same.
      await sql`UPDATE conditions.source_approval SET blocked = 'paused' WHERE source_id = ${other.id}`;
      expect((await poll(at(5), stations(5, 100), history)).error).toBeUndefined();
      expect(scans).toBe(2);
    } finally {
      await sql.end({ timeout: 1 });
    }
  }, 60_000);

  it("prices a summary without the room that deleted ones left in the table", async () => {
    const { sql } = db;
    const poll = await start();
    expect((await poll(at(0), stations(20), history)).outcome).toBe("changed");
    await build(0, 1);
    const before = await readMeasured(sql, [FLOW]);
    await sql`DELETE FROM conditions.observation_rollup_hourly WHERE hour_utc < now() - interval '20 hours'`;
    await sql`VACUUM ANALYZE conditions.observation_rollup_hourly`;
    const after = await readMeasured(sql, [FLOW]);
    expect(after.rows.hour! / before.rows.hour!).toBeCloseTo(1, 0);
  }, 60_000);
});
