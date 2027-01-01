import type { RecordDraft } from "@openconditions/ingest-framework";
import { observationId } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  ensureObservationPartitions,
  retentionClasses,
  writeSnapshot,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishFeatures, publishFlows, publishReadings } from "../pipeline/publish.js";
import { pollOf, recordPoll } from "./helpers/authority.js";

const source = { id: "nl-ndw-flow", freshnessWindowSec: 300 };
const model = { registry: productionRegistry(), instanceId: "test.local" };
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:01:05.000Z";
const T3 = "2026-10-01T10:02:05.000Z";
let db: TestDatabase;
let sql: postgres.Sql;
const classScans: string[] = [];
let liveCounts = 0;
let observing = false;

beforeAll(async () => {
  db = await createTestDatabase({
    pool: {
      max: 3,
      onnotice: () => {},
      debug: (_connection, query) => {
        if (!observing) return;
        const match = query.match(
          /^SELECT id, content_hash, revision,[\s\S]*FROM conditions\.(feature|situation|offer) WHERE source_id = \$1/,
        );
        if (match) classScans.push(match[1]!);
        if (/SELECT count\(\*\)::int AS live FROM conditions\.feature/.test(query)) liveCounts++;
      },
    },
  });
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(model.registry),
    now: new Date(T1),
  });
});

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  observing = false;
  classScans.length = 0;
  liveCounts = 0;
  await sql`TRUNCATE conditions.observation_latest, conditions.observation_turnover, conditions.feature, conditions.source_status,
    conditions.source_poll_attempt CASCADE`;
  await sql`TRUNCATE conditions.observation, conditions.observation_rollup_progress`;
});

const provenance = {
  origin: "feed",
  sourceId: source.id,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId: "s1",
  attribution: { provider: "Test publisher", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
};
const location = {
  geometry: { type: "Point", coordinates: [4.536, 52.024] },
  extent: "point",
  geometryOrigin: "site_table",
  fuzziness: "exact",
};

const feature = (id: string) => ({
  id: `oc:feature:${source.id}:${id}`,
  class: "feature",
  kind: "measurement_site",
  type: "traffic",
  temporality: "static",
  lifecycle: "operational",
  details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
  location,
  provenance: { ...provenance, recordId: id },
  freshness: { fetchedAt: T1 },
});

function reading(value: number, at: string): RecordDraft {
  const draft: RecordDraft = {
    class: "observation",
    kind: "observation",
    property: "traffic.speed",
    temporality: "live",
    subject: { kind: "feature", featureId: "oc:feature:nl-ndw-flow:s1" },
    result: { type: "quantity", value, unit: "km/h" },
    phenomenonTime: { instant: at },
    aggregation: "mean",
    location,
    provenance,
    freshness: { fetchedAt: at },
  };
  draft["id"] = observationId(source.id, draft as Parameters<typeof observationId>[1]);
  return draft;
}

async function publish(observations: RecordDraft[], at: string, rejected = 0) {
  const poll = await pollOf(sql, source, at);
  observing = true;
  try {
    return await publishReadings(sql, source, {
      observations,
      statesComplete: false,
      rejected,
      poll: { ...poll, payloadHashes: ["fixture-hash"] },
      now: at,
      model,
      durationMs: 25,
    });
  } finally {
    observing = false;
  }
}

async function seedFeatures(...ids: string[]) {
  await writeSnapshot(
    sql,
    source.id,
    { features: ids.map(feature) },
    { ...model, now: T1, complete: true },
  );
}

async function status() {
  const [row] = await sql`SELECT last_success_at, last_network_success_at, freshness_deadline,
    last_publication_at, publication_revision, last_outcome, last_row_count, active_event_count,
    last_inserted, last_updated, last_deleted, last_rejected, consecutive_failures, last_error
    FROM conditions.source_status WHERE source = ${source.id}`;
  return row;
}

const counts = { activeEvents: 1, rowCount: 1, inserted: 0, updated: 1, deleted: 0, rejected: 2 };

describe("publishReadings", () => {
  it("accepts an answer whose every reading is of an hour already summarised", async () => {
    await seedFeatures("s1");
    await sql`INSERT INTO conditions.observation_rollup_progress (period, finalized_before)
      VALUES ('hourly', ${new Date(Date.parse(T2) + 3_600_000).toISOString()})
      ON CONFLICT (period) DO UPDATE SET finalized_before = excluded.finalized_before`;
    const { summary } = await publish([reading(70, T2)], T2);
    expect(summary.observations).toMatchObject({ latest: 1, history: 0, pastRollup: 1 });
    expect(await status()).toMatchObject({ last_outcome: "changed", last_error: null });
  });

  it("publishes observations atomically with success status and the live feature count without metadata scans", async () => {
    await seedFeatures("s1", "withdrawn");
    await seedFeatures("s1");
    const metadata = await sql`SELECT id, record FROM conditions.feature ORDER BY id`;
    const history =
      await sql`SELECT feature_id, revision FROM conditions.feature_revision ORDER BY feature_id, revision`;
    await recordPoll(sql, source, {
      freshnessWindowSec: 300,
      outcome: "failed",
      attemptAt: T1,
      error: "fixture failure",
    });

    const first = await publish([reading(70, T2)], T2, 2);
    expect(first.counts).toEqual(counts);
    expect(first.summary.observations).toMatchObject({ latest: 1, history: 1, unchanged: 0 });
    expect(first.summary.changed).toEqual([]);
    expect(await status()).toEqual({
      last_success_at: new Date(T2),
      last_network_success_at: new Date(T2),
      freshness_deadline: new Date("2026-10-01T10:06:05.000Z"),
      last_publication_at: new Date(T2),
      publication_revision: "1",
      last_outcome: "changed",
      last_row_count: 1,
      active_event_count: 1,
      last_inserted: 0,
      last_updated: 1,
      last_deleted: 0,
      last_rejected: 2,
      consecutive_failures: 0,
      last_error: null,
    });
    const [attempt] = await sql`SELECT outcome, network_validated, published, active_event_count,
      inserted, updated, deleted, rejected, payload_hashes, finished_at IS NOT NULL AS finished
      FROM conditions.source_poll_attempt WHERE source = ${source.id} ORDER BY id DESC LIMIT 1`;
    expect(attempt).toEqual({
      outcome: "changed",
      network_validated: true,
      published: true,
      active_event_count: 1,
      inserted: 0,
      updated: 1,
      deleted: 0,
      rejected: 2,
      payload_hashes: ["fixture-hash"],
      finished: true,
    });

    const second = await publish([reading(50, T3)], T3);
    expect(second.counts).toEqual({ ...counts, rejected: 0 });
    expect(await status()).toMatchObject({
      last_success_at: new Date(T3),
      last_publication_at: new Date(T3),
      publication_revision: "2",
    });
    expect(await sql`SELECT value_num FROM conditions.observation_latest`).toEqual([
      { value_num: 50 },
    ]);
    expect(
      await sql`SELECT value_num FROM conditions.observation ORDER BY phenomenon_start`,
    ).toEqual([{ value_num: 70 }, { value_num: 50 }]);
    expect(await sql`SELECT id, record FROM conditions.feature ORDER BY id`).toEqual(metadata);
    expect(
      await sql`SELECT feature_id, revision FROM conditions.feature_revision ORDER BY feature_id, revision`,
    ).toEqual(history);
    expect(liveCounts).toBe(2);
    expect(classScans).toEqual([]);
  });

  it("advances publication and freshness for empty and duplicate-reading polls without changing retained observations", async () => {
    await seedFeatures("s1");
    await publish([reading(70, T1)], T1);
    const duplicate = await publish([reading(70, T1)], T2);
    expect(duplicate.summary.observations).toMatchObject({ unchanged: 1, history: 0 });
    expect(duplicate.counts).toEqual({ ...counts, updated: 0, rejected: 0 });
    const empty = await publish([], T3);
    expect(empty.counts).toEqual({ ...counts, updated: 0, rejected: 0 });
    expect(await status()).toMatchObject({
      last_success_at: new Date(T3),
      last_network_success_at: new Date(T3),
      last_publication_at: new Date(T3),
      publication_revision: "3",
      last_row_count: 1,
      last_updated: 0,
    });
    expect(await sql`SELECT value_num FROM conditions.observation_latest`).toEqual([
      { value_num: 70 },
    ]);
    expect(await sql`SELECT value_num FROM conditions.observation`).toEqual([{ value_num: 70 }]);
    expect(liveCounts).toBe(3);
    expect(classScans).toEqual([]);
  });
  it("rolls back observation writes when closing the publication status fails", async () => {
    await seedFeatures("s1");
    await publish([reading(70, T1)], T1);
    await publish([], T1);
    const before = await status();
    const poll = await pollOf(sql, source, T2);
    await sql`ALTER TABLE conditions.source_status ADD CONSTRAINT reject_readings_update CHECK (last_updated <> 1)`;
    try {
      await expect(
        publishReadings(sql, source, {
          observations: [reading(50, T2)],
          statesComplete: false,
          rejected: 0,
          poll,
          now: T2,
          model,
          durationMs: 25,
        }),
      ).rejects.toThrow(/reject_readings_update/);
    } finally {
      await sql`ALTER TABLE conditions.source_status DROP CONSTRAINT reject_readings_update`;
    }
    expect(await status()).toEqual(before);
    expect(await sql`SELECT value_num FROM conditions.observation_latest`).toEqual([
      { value_num: 70 },
    ]);
    expect(await sql`SELECT value_num FROM conditions.observation`).toEqual([{ value_num: 70 }]);
    expect(
      await sql`SELECT outcome, published FROM conditions.source_poll_attempt WHERE id = ${poll.id}`,
    ).toEqual([{ outcome: "running", published: false }]);
  });
});

describe("sites that came with what nobody can store", () => {
  /** One answer of a single endpoint, which speaks for everything the source has. */
  const publishSites = async (
    at: string,
    { observations = [], offers = [] }: { observations?: RecordDraft[]; offers?: RecordDraft[] },
  ) => {
    const poll = await pollOf(sql, source, at);
    const main = { main: true };
    const { outcome } = await publishFeatures(sql, source, {
      output: { features: [feature("s1")], observations, offers },
      whole: { features: true, offers: false, states: false },
      rejected: 0,
      poll: { ...poll, answered: { records: main, offers: main } },
      now: at,
      model,
      durationMs: 25,
    });
    const [until] = await sql<{ readings: Date; offers: Date; records: Date }[]>`
      SELECT readings_until AS readings, offers_until AS offers, records_until AS records
        FROM conditions.source_evidence WHERE source = ${source.id}`;
    return { outcome, until: until!, error: (await status())?.["last_error"] };
  };
  const unreadable = (at: string): RecordDraft => ({
    ...reading(70, at),
    result: { type: "quantity", value: 70, unit: "furlong" },
  });
  const price = {
    class: "offer",
    id: `oc:offer:${source.id}:p1`,
    provenance: { ...provenance, recordId: "p1" },
  };

  it("keep their own part, and confirm neither states nor prices", async () => {
    const first = await publishSites(T1, { observations: [reading(60, T1)] });
    expect(first).toMatchObject({ outcome: "changed", error: null });
    const states = await publishSites(T2, { observations: [unreadable(T2)] });
    expect(states).toMatchObject({
      outcome: "changed",
      error: expect.stringMatching(/^every observation of the answer was refused \(1\)/),
    });
    expect(states.until.records.getTime()).toBeGreaterThan(first.until.records.getTime());
    expect(states.until.readings).toEqual(first.until.readings);
    const prices = await publishSites(T3, {
      observations: [reading(61, T3)],
      offers: [price],
    });
    expect(prices.error).toMatch(/^every offer of the answer was refused \(1\)/);
    expect(prices.until.offers).toEqual(states.until.offers);
    expect(prices.until.records.getTime()).toBeGreaterThan(states.until.records.getTime());
    expect(prices.until.readings.getTime()).toBeGreaterThan(first.until.readings.getTime());
  });

  it("confirm both where one of several can be stored", async () => {
    const other = unreadable(T2);
    const { until } = await publishSites(T1, { observations: [reading(60, T1)] });
    const mixed = await publishSites(T2, {
      observations: [reading(65, T2), { ...other, id: `${String(other["id"])}x` }],
    });
    expect(mixed.error).toBeNull();
    expect(mixed.until.readings.getTime()).toBeGreaterThan(until.readings.getTime());
  });
});

it("quarantines repeated same-size station renames before replacing the publication", async () => {
  const flow = async (sites: string[], at: string, stableSeries = true, provider = "Stable") => {
    const poll = await pollOf(sql, source, at);
    const observations = sites.map((site) => {
      const draft = reading(80, at);
      draft["subject"] = { kind: "feature", featureId: `oc:feature:${source.id}:${site}` };
      draft["provenance"] = {
        ...provenance,
        recordId: site,
        attribution: { provider, license: "CC0-1.0" },
      };
      draft["id"] = observationId(source.id, draft as Parameters<typeof observationId>[1]);
      return draft;
    });
    return publishFlows(sql, source, {
      model,
      poll,
      now: at,
      durationMs: 25,
      rejected: 0,
      output: { features: sites.map(feature), observations, situations: [] },
      featuresComplete: true,
      situationsComplete: true,
      stableSeries,
    });
  };
  const initial = await flow(["a", "b"], T1);
  expect(initial.summary.observations.turnover).toMatchObject({
    births: 2,
    overlap: 0,
    receipts: 1,
    descriptors: 2,
  });
  expect(initial.summary.observations.turnover?.bytes).toBeGreaterThan(0);
  const restated = await flow(["a", "b"], T2);
  expect(restated.summary.observations.turnover).toMatchObject({
    births: 0,
    overlap: 2,
    receipts: 0,
    descriptors: 0,
    bytes: 0,
  });
  const changed = await flow(["a", "b"], T3, true, "Revised");
  expect(changed.summary.observations.turnover).toMatchObject({
    births: 0,
    overlap: 2,
    receipts: 1,
    descriptors: 2,
  });
  const before = await status();
  for (const at of ["2026-10-01T10:03:05.000Z", "2026-10-01T10:04:05.000Z"]) {
    await expect(flow(["c", "d"], at)).rejects.toThrow(/traffic.speed.*2 new.*0 of 2.*bytes/);
  }
  expect((await status())?.last_publication_at).toEqual(before?.last_publication_at);
  expect(await sql`SELECT id FROM conditions.feature WHERE tombstoned_at IS NOT NULL`).toHaveLength(
    0,
  );
  expect(await sql`SELECT series_id FROM conditions.observation_latest`).toHaveLength(2);
  const renewed = await flow(["c", "d"], "2026-10-01T10:05:05.000Z", false);
  expect(renewed.summary.observations.turnover?.births).toBe(2);
});

it("rolls back an atomic publication when one measurement is already closed", async () => {
  await seedFeatures("held");
  const poll = await pollOf(sql, source, T1);
  await sql`INSERT INTO conditions.observation_rollup_progress VALUES ('hourly','2026-10-01T10:00:00Z')`;
  const observations = [reading(40, "2026-10-01T09:30:00Z"), reading(50, T1)];
  await expect(
    publishFlows(sql, source, {
      poll,
      now: T1,
      model,
      durationMs: 25,
      atomic: true,
      rejected: 0,
      output: { features: [feature("s1")], observations, situations: [] },
      featuresComplete: true,
      situationsComplete: true,
    }),
  ).rejects.toThrow(/1 reading.*rollup/);
  expect(await sql`SELECT id FROM conditions.feature WHERE tombstoned_at IS NULL`).toEqual([
    { id: feature("held").id },
  ]);
  expect(await sql`SELECT series_id FROM conditions.observation`).toHaveLength(0);
  expect(
    await sql`SELECT published FROM conditions.source_poll_attempt WHERE id=${poll.id}`,
  ).toEqual([{ published: false }]);
  await expect(
    writeSnapshot(
      sql,
      source.id,
      { observations },
      { ...model, now: T1, complete: false, atomicCandidate: true },
    ),
  ).rejects.toThrow(/1 reading.*rollup/);
  expect(await sql`SELECT series_id FROM conditions.observation_latest`).toHaveLength(0);
});
