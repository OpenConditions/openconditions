import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  rollupObservations,
  syncSources,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { readApprovals } from "../acquisition/stored.js";
import { readMeasured } from "../capacity/measured.js";
import { queueRemoval, removeUnselected } from "../capacity/selection-cleanup.js";
import { deriveBaselines } from "../pipeline/baseline-derive.js";
import { deriveSegmentProfiles } from "../pipeline/segment-profile.js";
import { refreshSegmentSpeed } from "../pipeline/segment-speed.js";
import { matchSensors } from "../pipeline/sensor-match.js";
import { catalogueSources } from "../sources.js";
import { approveFeed } from "./helpers/authority.js";
import { testPlan } from "./helpers/catalog.js";
import {
  FLOW,
  flowFeed,
  flowPoller,
  MODEL_INSTANCE,
  type Site,
  stationResults,
} from "./helpers/flow-poll.js";
import { seedProfileGraph } from "./helpers/flow-series.js";

const registry = productionRegistry();
const HOUR = 3_600_000;
/** A whole hour that closed long enough ago to be rolled up, within what is kept. */
const START = Math.floor(Date.now() / HOUR) * HOUR - 10 * HOUR;
const at = (minutes: number) => new Date(START + minutes * 60_000).toISOString();

const sites = (step: number): Site[] => [
  {
    id: "stretch",
    line: [
      [5.001, 52],
      [5.099, 52],
    ],
    lanes: [
      { key: "l1", speed: 96.5 + step, count: 7 },
      { key: "l2", speed: 41 + step / 3, count: 3 },
    ],
  },
  {
    id: "queue",
    line: [[5.05, 52.00001]],
    lanes: [
      { key: "l1", speed: 12, count: 2 },
      { key: "l2", speed: 9 + step, count: 5 },
    ],
  },
  {
    id: "stated",
    line: [[5.07, 52.00001]],
    lanes: [{ key: "l1", speed: 70, count: 4 }],
    los: "heavy",
  },
];

const open: TestDatabase[] = [];
/** A database with one road, a free-flow speed for each site and the feed polled for an hour. */
async function polled(outputs?: readonly string[]) {
  const db = await createTestDatabase({ pool: { max: 3 } });
  open.push(db);
  const { sql } = db;
  await ensureObservationPartitions(sql, { classes: retentionClasses(registry), now: new Date() });
  await seedProfileGraph(sql);
  await syncSources(sql, catalogueSources({ ...testPlan([]).catalog, feeds: [flowFeed()] }));
  await sql`
    INSERT INTO conditions.osm_road (way_id, geom, highway, oneway, region, imported_at)
    VALUES (1, ST_GeomFromText('LINESTRING(5 52, 5.1 52)', 4326), 'motorway', true, 'nl', now())`;
  await sql`
    INSERT INTO conditions.road_segment
      (segment_id, way_id, dir, geom, highway, length_m, min_zoom, free_flow_kph, computed_at)
    VALUES ('1:f', 1, 'f', ST_GeomFromText('LINESTRING(5 52, 5.1 52)', 4326), 'motorway', 6850, 5,
            120, now())`;
  for (const site of ["stretch", "queue"]) {
    await sql`
      INSERT INTO conditions.sensor_baseline
        (subject_key, source, dow_bucket, tod_bucket, free_flow_kph, method, sample_count, computed_at)
      VALUES (${`feature:oc:feature:${FLOW}:${site}`}, ${FLOW}, -1, -1, 110, 'native', 100, now())`;
  }
  const poll = flowPoller(sql, outputs);
  const results = [];
  for (let step = 0; step < 6; step++) results.push(await poll(at(step * 10), sites(step)));
  return { sql, poll, results };
}

beforeAll(() =>
  vi.stubEnv(
    "SEGMENT_REGIONS",
    JSON.stringify([{ id: "nl", bbox: [3.31, 50.75, 7.09, 53.51], tz: "Europe/Amsterdam" }]),
  ),
);
afterAll(() => vi.unstubAllEnvs());
afterEach(async () => {
  await Promise.all(open.splice(0).map((db) => db.close()));
}, 30_000);

/** What the primary goes by once `feed` is committed as it is given. */
async function committed(sql: TestDatabase["sql"], feed: ReturnType<typeof flowFeed>) {
  await sql.begin((tx) => queueRemoval(tx, feed));
  return { approvals: await readApprovals(sql) };
}

const count = async (sql: TestDatabase["sql"], table: string, where = "true") =>
  Number((await sql.unsafe(`SELECT count(*) AS n FROM conditions.${table} WHERE ${where}`))[0]!.n);

describe("a poll without its lanes and counts", () => {
  it("leaves the stations, skips, matches, profiles and routing as they are with them", async () => {
    const [whole, narrow] = await Promise.all([
      polled(),
      polled(["speeds", "overlays", "history"]),
    ]);
    const derived = async ({ sql, results }: Awaited<ReturnType<typeof polled>>) => {
      const now = at(51);
      await matchSensors(sql, () => now);
      const matches = await sql`
        SELECT subject_key, segment_id, from_fraction, to_fraction, location_hash
          FROM conditions.sensor_segment ORDER BY 1, 2, 3`;
      await refreshSegmentSpeed(sql, () => now, {});
      const speeds = await sql`
        SELECT segment_id, from_fraction, to_fraction, current_kph, free_flow_kph, speed_ratio, los,
               contributing, is_estimated, confidence, observed_at, field_sources,
               field_contributors, permission_licenses
          FROM conditions.segment_speed ORDER BY 1, 2, 3`;
      await rollupObservations(sql, { registry, period: "hourly", now: new Date() });
      await deriveBaselines(sql, { minSamples: 3 });
      await deriveSegmentProfiles(sql, () => now, { minSamples: 3 });
      return {
        stations: await stationResults(sql),
        skipped: results.map(({ skipped, rejected }) => ({ skipped, rejected })),
        matches: [...matches],
        speeds: [...speeds],
        baselines: [
          ...(await sql`SELECT subject_key, method, free_flow_kph, sample_count, contributing
            FROM conditions.sensor_baseline ORDER BY 1, 2`),
        ],
        profiles: [
          ...(await sql`SELECT segment_id, from_fraction, to_fraction, dow, tod_hour, speed_kph,
            sample_count, contributing FROM conditions.segment_profile ORDER BY 1, 2, 3, 4, 5`),
        ],
        situations: [
          ...(await sql`SELECT id, record FROM conditions.situation
            WHERE tombstoned_at IS NULL ORDER BY id`),
        ],
      };
    };
    const [full, less] = [await derived(whole), await derived(narrow)];
    expect(less).toEqual(full);
    // The comparison is of something: every part has rows.
    const { stations, ...parts } = full;
    const rows = { ...parts, ...stations };
    expect(Object.entries(rows).filter(([, part]) => part.length === 0)).toEqual([]);
    expect(full.skipped[0]).toEqual({ skipped: { no_geometry: 1 }, rejected: 1 });

    const readings = (sql: TestDatabase["sql"]) => count(sql, "observation_latest");
    expect(await readings(whole.sql)).toBe(17);
    expect(await readings(narrow.sql)).toBe(4);
    expect(await count(narrow.sql, "feature_component")).toBe(0);
    expect(await count(whole.sql, "feature_component")).toBe(10);
  }, 120_000);
});

describe("what a poll took", () => {
  it("is stored by the statement that closes it, and read back per source", async () => {
    const { sql } = await polled();
    await sql`ANALYZE`;
    const attempts = await sql<{ requests: number; received: string; wal: string }[]>`
      SELECT requests, received_bytes AS received, wal_bytes AS wal
        FROM conditions.source_poll_attempt WHERE source = ${FLOW} ORDER BY attempted_at`;
    expect(attempts).toHaveLength(6);
    for (const [step, { requests, received, wal }] of attempts.entries()) {
      expect(requests).toBe(1);
      expect(Number(received)).toBe(JSON.stringify(sites(step)).length);
      expect(Number(wal)).toBeGreaterThan(1000);
    }
    const { feeds, rows, databaseBytes } = await readMeasured(
      sql,
      [FLOW, "never-polled"],
      [5, 51.9, 5.06, 52.1],
    );
    expect(feeds.get("never-polled")).toEqual({
      polls: 0,
      series: [],
      records: 0,
      derived: 0,
    });
    expect(feeds.get(FLOW)).toMatchObject({
      polls: 6,
      requests: { low: 1, mean: 1, high: 1 },
      walBytes: { low: expect.any(Number) },
      // One point and its queue fit. The other point lies outside and
      // the line from 5.001 to 5.099 crosses the eastern limit at 5.06.
      records: 4,
      derived: 1,
      // Six of the 17 latest readings describe the inside point.
      insideArea: 8 / 21,
      series: [
        { property: "traffic.los", component: false, series: 1 },
        { property: "traffic.speed", component: false, series: 3 },
        { property: "traffic.speed", component: true, series: 5 },
        { property: "traffic.volume", component: false, series: 3 },
        { property: "traffic.volume", component: true, series: 5 },
      ],
    });
    expect(rows.latest).toBeGreaterThan(100);
    expect(rows.sample).toBeGreaterThan(10);
    expect(databaseBytes).toBeGreaterThan(1e6);

    const share = async () =>
      (await readMeasured(sql, [FLOW], [5, 51.9, 5.06, 52.1])).feeds.get(FLOW)?.insideArea;
    await sql`UPDATE conditions.situation SET geom = NULL WHERE source_id = ${FLOW}`;
    expect(await share()).toBeUndefined();
    await sql`UPDATE conditions.feature SET tombstoned_at = now(), tombstone_reason = 'withdrawn' WHERE source_id=${FLOW}`;
    await sql`UPDATE conditions.situation SET tombstoned_at = now(), tombstone_reason = 'withdrawn' WHERE source_id=${FLOW}`;
    expect(await share()).toBe(6 / 17);
    // A located offer contributes its own geometry, independently of its subject.
    await sql`INSERT INTO conditions.offer
      (publication_version,selection_version,deadline_version,id,record,canonical_id,kind,domain,
       temporality,source_id,source_record_id,origin,access_mode,privacy_class,instance_id,revision,
       recorded_at,content_hash,fetched_at,subject_class,subject_id,currency,geom)
      SELECT 1,1,1,'local-offer','{}','local-offer','tariff',domain,temporality,source_id,'local',
             origin,access_mode,privacy_class,instance_id,1,now(),'h',now(),'feature',id,'EUR',
             ST_SetSRID(ST_MakePoint(5.01,52),4326)
        FROM conditions.feature WHERE source_id=${FLOW} LIMIT 1`;
    expect(await share()).toBe(7 / 18);
    await sql`UPDATE conditions.offer SET geom = NULL WHERE id='local-offer'`;
    expect(await share()).toBeUndefined();
    await sql`DELETE FROM conditions.offer WHERE id='local-offer'`;
    await sql`UPDATE conditions.observation_latest SET geom = NULL WHERE source_id = ${FLOW} AND property='traffic.los'`;
    expect(await share()).toBeUndefined();
  }, 120_000);
});

describe("narrowing what is kept", () => {
  it("removes it everywhere and leaves the rest as it was", async () => {
    const { sql, poll } = await polled();
    await rollupObservations(sql, { registry, period: "hourly", now: new Date() });
    const before = await stationResults(sql);
    const version = async () =>
      (await sql`SELECT version, repair_floor FROM conditions.source_publication`)[0]!;
    const from = await version();

    const feed = flowFeed(["speeds", "history"]);
    await approveFeed(sql, feed);
    const plan = await committed(sql, feed);
    const deps = { registry, instanceId: MODEL_INSTANCE, now: () => at(70) };
    await removeUnselected(sql, plan, deps);

    expect(await stationResults(sql)).toEqual(before);
    expect(await count(sql, "observation_latest")).toBe(4);
    expect(await count(sql, "observation_rollup_hourly")).toBeGreaterThan(0);
    expect(await count(sql, "feature_component")).toBe(0);
    expect(await count(sql, "feature_revision", "snapshot ? 'components'")).toBeGreaterThan(0);
    expect(await count(sql, "feature", "record ? 'components' AND tombstoned_at IS NULL")).toBe(0);
    expect(await count(sql, "situation", "tombstoned_at IS NULL")).toBe(0);
    // A peer that had read the lanes compares everything anew.
    const to = await version();
    expect(Number(to.version)).toBeGreaterThan(Number(from.version));
    expect(Number(to.repair_floor)).toBeGreaterThan(Number(from.version));

    // Done once, it changes nothing more.
    const settled = await version();
    await removeUnselected(sql, plan, deps);
    expect(await version()).toEqual(settled);

    // The next poll brings none of it back.
    await poll(at(80), sites(7), ["speeds", "history"]);
    expect(await count(sql, "observation_latest")).toBe(4);
    expect(await count(sql, "situation", "tombstoned_at IS NULL")).toBe(0);
  }, 120_000);

  it("drops the history alone where that is what is left out", async () => {
    const { sql, poll } = await polled();
    await rollupObservations(sql, { registry, period: "hourly", now: new Date() });
    await matchSensors(sql, () => at(51));
    await deriveBaselines(sql, { minSamples: 3 });
    await deriveSegmentProfiles(sql, () => at(51), { minSamples: 3 });
    expect(await count(sql, "segment_profile")).toBeGreaterThan(0);
    expect(await count(sql, "sensor_baseline", "method = 'derived'")).toBeGreaterThan(0);
    const kept = ["speeds", "volumes", "channels", "overlays"];
    const feed = flowFeed(kept);
    await approveFeed(sql, feed);
    const plan = await committed(sql, feed);
    await removeUnselected(sql, plan, { registry, instanceId: MODEL_INSTANCE, now: () => at(70) });
    expect(await count(sql, "observation")).toBe(0);
    expect(await count(sql, "observation_rollup_hourly")).toBe(0);
    expect(await count(sql, "observation_latest")).toBe(17);
    expect(await count(sql, "observation_latest", "retention_days IS NOT NULL")).toBe(0);
    expect(await count(sql, "segment_profile")).toBe(0);
    expect(await count(sql, "sensor_baseline", "method = 'derived'")).toBe(0);
    expect(await count(sql, "sensor_baseline", "method = 'native'")).toBe(2);
    await poll(at(80), sites(8), kept);
    expect(await count(sql, "observation")).toBe(0);
    expect(await count(sql, "observation_latest")).toBe(17);
  }, 120_000);

  it("stops where the selection was widened again meanwhile", async () => {
    const { sql } = await polled();
    const plan = {
      ...(await committed(sql, flowFeed(["speeds"]))),
      approvals: new Map(
        [...(await readApprovals(sql))].map(([id, a]) => [id, { ...a, execution: "x1.narrower" }]),
      ),
    };
    await removeUnselected(sql, plan, { registry, instanceId: MODEL_INSTANCE, now: () => at(70) });
    expect(await count(sql, "observation_latest")).toBe(17);
    expect(await count(sql, "observation")).toBeGreaterThan(0);
  }, 120_000);
});
