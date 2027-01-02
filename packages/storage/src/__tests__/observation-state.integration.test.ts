import { contentHash } from "@openconditions/model";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { LatestCache } from "../latest-cache.js";
import { ensureObservationPartitions, retentionClasses } from "../observation-partitions.js";
import { type WriteContext, writeSnapshot } from "../write-records.js";
import { observationDraft } from "./drafts.js";
import { historyRegistry } from "./history-registry.js";

type Rec = Record<string, unknown>;
const source = "nl-ndw-flow";
const time = (minute: string) => `2026-10-01T10:${minute}:00.000Z`;
const ctx = {
  registry: historyRegistry(),
  instanceId: "test.local",
  now: time("20"),
  complete: false,
};
let db: TestDatabase;

beforeAll(async () => {
  db = await createTestDatabase();
  await ensureObservationPartitions(db.sql, {
    classes: retentionClasses(ctx.registry),
    now: new Date(ctx.now),
  });
});
afterAll(async () => {
  await db?.close();
});
beforeEach(async () => {
  await db.sql`TRUNCATE conditions.observation_latest, conditions.observation_revision, conditions.observation CASCADE`;
});

const los = (minute: string, value: string, expiresAt?: string) =>
  observationDraft(
    "traffic.los",
    { type: "category", value, vocabulary: "los" },
    {
      at: time(minute),
      freshness: { fetchedAt: ctx.now, ...(expiresAt && { expiresAt }) },
    },
  );
const write = (observations: Rec[], options: Partial<WriteContext> = {}) =>
  writeSnapshot(db.sql, source, { observations }, { ...ctx, ...options });
async function latest() {
  const rows = await db.sql<{ record: Rec; expires_at: Date | null; since_at: Date }[]>`
    SELECT conditions.observation_record(template, reading) AS record, expires_at, since_at
      FROM conditions.observation_latest WHERE source_id = ${source}`;
  expect(rows).toHaveLength(1);
  return rows[0]!;
}

it.each([undefined, time("25")])("ignores an older bulk reading with expiry %s", async (expiry) => {
  await write([los("10", "queuing", time("50"))]);
  const before = await latest();
  expect(before.expires_at).toEqual(new Date(time("50")));
  const late = await write([los("05", "free_flow", expiry)]);
  expect(late.observations).toMatchObject({ unchanged: 1, latest: 0 });
  expect(await latest()).toEqual(before);
  await write([los("15", "queuing", time("55"))]);
  expect((await latest()).expires_at).toEqual(new Date(time("55")));
});

it("keeps a later on-demand change separate from history before the held state", async () => {
  const answer = (minute: string, value: string) => {
    const draft = los(minute, value, time("55"));
    return {
      ...draft,
      provenance: { ...(draft["provenance"] as Rec), accessMode: "on_demand" },
      validUntil: time("59"),
    };
  };
  await write([answer("10", "queuing")]);
  await write([answer("15", "free_flow"), answer("05", "free_flow")]);
  expect((await latest()).since_at).toEqual(new Date(time("15")));
});

it.each([
  ["10", false],
  ["15", false],
  ["10", true],
] as const)(
  "moves merged credit on a warm cache at minute %s (measured %s)",
  async (minute, measured) => {
    const cache = new LatestCache(10);
    async function publish(minute: string, provider: string, writer = cache) {
      const draft = measured
        ? observationDraft(
            "traffic.speed",
            { type: "quantity", value: 55, unit: "km/h" },
            { at: time(minute), aggregation: "mean" },
          )
        : los(minute, "queuing");
      const provenance = {
        ...(draft["provenance"] as Rec),
        mergedSources: [
          { source: "other", recordId: "sample", attribution: { provider, license: "CC0-1.0" } },
        ],
      };
      const latestCache = writer.begin(source);
      const summary = await write([{ ...draft, provenance }], { latestCache });
      expect(summary.rejected).toEqual([]);
      latestCache.commit();
      return summary.observations;
    }
    await publish("10", "First");
    if (measured) await publish("10", "First");
    expect(cache.size).toBe(1);
    expect(await publish(minute, "Second")).toMatchObject({ latest: 1, unchanged: 0 });
    expect((await latest()).record["provenance"]).toMatchObject({
      mergedSources: [{ attribution: { provider: "Second" } }],
    });
    if (measured) {
      const [credit] = await db.sql`SELECT r.provenance FROM conditions.observation o
      JOIN conditions.observation_descriptor d ON d.id=o.descriptor_id
      JOIN conditions.contributor_receipt r ON r.id=d.receipt_id`;
      expect(credit?.provenance).toMatchObject({
        mergedSources: [{ attribution: { provider: "Second" } }],
      });
    }
    // Another writer may correct only the merged credit, leaving the content hash unchanged.
    expect(await publish(minute, "Third", new LatestCache(10))).toMatchObject({ latest: 1 });
    expect(await publish(minute, "Second")).toMatchObject({ latest: 1, unchanged: 0 });
  },
);

it.each([true, false])("rejects just the unhashable draft (first = %s)", async (first) => {
  const bad: Rec = { ...los(first ? "05" : "15", "free_flow"), unknownExtra: true };
  const good = los("10", "queuing");
  const drafts = first ? [bad, good] : [good, bad];
  await expect(write(drafts, { atomicCandidate: true })).rejects.toThrow();
  expect(await db.sql`SELECT 1 FROM conditions.observation_latest`).toHaveLength(0);
  const summary = await write(drafts);
  expect(summary.rejected).toMatchObject([
    {
      class: "observation",
      id: bad["id"],
      issues: [{ message: expect.stringContaining("unknownExtra") }],
    },
  ]);
  expect((await latest()).record["id"]).toBe(good["id"]);
});

const suppression = {
  featureId: "oc:feature:nl-ndw-flow:s1",
  property: "traffic.los",
  measuredAt: time("15"),
  rank: "1",
  signature: "suppression",
  suppressed: true,
};
const suppress = () => write([], { observationRevisions: [suppression], atomicCandidate: true });

it("rehashes suppressed readings", async () => {
  await write([los("10", "queuing", time("50"))]);
  const before = (await latest()).record;
  expect((await suppress()).observations.ended).toBe(1);
  const { record, expires_at } = await latest();
  expect(expires_at).toEqual(new Date(ctx.now));
  expect(record["validUntil"]).toBe(ctx.now);
  expect(record["contentHash"]).toBe(contentHash(record));
  expect(record["contentHash"]).not.toBe(before["contentHash"]);
  expect((await suppress()).observations.ended).toBe(0);
  expect((await latest()).record).toEqual(record);
});

it("keeps suppression authority even with no live series to end", async () => {
  const summary = await suppress();
  expect(summary.observations.ended).toBe(0);
  expect(await db.sql`SELECT suppressed FROM conditions.observation_revision`).toEqual([
    { suppressed: true },
  ]);
});
