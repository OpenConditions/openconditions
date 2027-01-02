import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  listFeatures,
  listLatestObservations,
  listOffers,
  listSituations,
} from "@openconditions/core";
import { observationId, type RecordClass } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import { readRecordArchive } from "@openconditions/publishers";
import { syncSources, writeRecord, writeSnapshot } from "@openconditions/storage";
import { acceptSource, createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { buildDailyArchive } from "../pipeline/archive-build.js";
import { writeSiteReadings } from "./helpers/flow-series.js";
import { situationDraft } from "./helpers/situations.js";

/**
 * A night's files hold what the public lists give at the same instant. Two feeds state the
 * same of every class. The polls of one stopped hours ago, and its rows are still stored.
 */
type Rec = Record<string, unknown>;
const WRITTEN = "2026-09-07T00:00:00.000Z";
const NIGHT = "2026-09-07T03:30:00.000Z";
const LATER = "2026-09-07T12:00:00.000Z";
const LIVE = "de-live";
const STOPPED = "de-stopped";
const registry = productionRegistry();
const model = { registry, instanceId: "test.local" };

let db: TestDatabase;
beforeAll(async () => {
  db = await createTestDatabase();
});
afterAll(async () => {
  await db?.close();
}, 30_000);

const provenance = (sourceId: string, recordId: string, over: Rec = {}) => ({
  origin: "feed",
  sourceId,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "Publisher", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
  ...over,
});
const location = {
  geometry: { type: "Point", coordinates: [8.4, 49] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
};
const record = (cls: RecordClass, source: string, local: string, over: Rec): Rec => ({
  id: `oc:${cls}:${source}:${local}`,
  class: cls,
  location,
  provenance: provenance(source, local),
  freshness: { fetchedAt: WRITTEN },
  ...over,
});
const site = (source: string, local: string, over: Rec = {}) =>
  record("feature", source, local, {
    kind: "measurement_site",
    type: "traffic",
    temporality: "static",
    lifecycle: "operational",
    details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
    ...over,
  });
const rate = (source: string, local: string, over: Rec = {}) =>
  record("offer", source, local, {
    kind: "parking_rate",
    temporality: "static",
    subject: { class: "feature", id: `oc:feature:${source}:site` },
    currency: "EUR",
    elements: [
      { components: [{ type: "parking_time", price: { amount: "2.50", currency: "EUR" } }] },
    ],
    minPrice: { amount: "2.50", currency: "EUR" },
    maxPrice: { amount: "20.00", currency: "EUR" },
    validity: { status: "active" },
    ...over,
  });
const expiring = { fetchedAt: WRITTEN, expiresAt: "2026-09-07T03:00:00.000Z" };
const past = (status = "active") => ({
  status,
  start: "2026-09-06T08:00:00Z",
  end: "2026-09-07T02:00:00Z",
});

async function write(source: string, drafts: Parameters<typeof writeSnapshot>[2]) {
  const summary = await writeSnapshot(db.sql, source, drafts, {
    ...model,
    now: WRITTEN,
    complete: false,
  });
  expect(summary.rejected).toEqual([]);
}

/** A price a reader of the instance reported, as its evidence stands. */
async function reported(component: string, evidence: string, expiresAt: string) {
  const draft: Rec = {
    class: "observation",
    kind: "observation",
    property: "fuel.price",
    temporality: "live",
    subject: {
      kind: "feature",
      featureId: "oc:feature:de-live:station",
      componentKey: component,
    },
    result: { type: "money", amount: "1.879", currency: "EUR", per: "L" },
    phenomenonTime: { instant: WRITTEN },
    aggregation: "instantaneous",
    location,
    provenance: provenance("crowd", component, {
      origin: "crowd",
      sourceFormat: "crowd",
      reporter: { keyId: "SECRET_REPORTER_KEY" },
      privacy: { class: "crowd_pseudonym" },
    }),
    freshness: { fetchedAt: WRITTEN, expiresAt },
  };
  draft["id"] = observationId(model.instanceId, draft as never);
  const written = await writeRecord(db.sql, { draft }, { ...model, now: WRITTEN });
  expect(written).toMatchObject({ status: expect.not.stringMatching("rejected") });
  await db.sql`UPDATE conditions.observation_latest
    SET evidence_state = ${evidence}, confidence_score = 0.8, corroborations = 2
    WHERE crowd_record_id = ${draft["id"] as string}`;
  return draft["id"] as string;
}

beforeEach(async () => {
  const { sql } = db;
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.feature_canonical,
    conditions.offer, conditions.observation_latest, conditions.observation, conditions.source,
    conditions.source_status, conditions.source_endpoint, conditions.source_authority,
    conditions.instance_recovery, conditions.source_approval CASCADE`;
  await syncSources(
    sql,
    [LIVE, STOPPED].map((id) => ({
      id,
      domain: "roads",
      format: "datex2",
      product: "events",
      tier: "authoritative",
      country: "DE",
      operator: id,
      license: "CC0-1.0",
      attribution: id,
      restricted: false,
      cadenceSec: 300,
      freshnessWindowSec: 900,
    })),
  );
  for (const source of [LIVE, STOPPED]) {
    // A flow poll holds every situation of its source, so the readings come first.
    const geometry = { type: "Point" as const, coordinates: [8.4, 49] };
    await writeSiteReadings(
      sql,
      source,
      ["site", "expired"].map((local) => ({ site: local, geometry, at: WRITTEN, speed: 80 })),
      WRITTEN,
      { catalogued: false },
    );
    await sql`UPDATE conditions.observation_latest SET expires_at = ${expiring.expiresAt}
      WHERE source_id = ${source} AND feature_id LIKE '%:expired'`;
    const event = (local: string, over: Rec = {}) => situationDraft(local, over, source);
    await write(source, {
      situations: [
        event("open"),
        event("scheduled", { validity: { status: "planned", start: "2026-10-01T08:00:00Z" } }),
        event("over", { validity: past() }),
        event("ended", { validity: past("ended") }),
        event("expired", { freshness: expiring }),
      ],
      features: [
        site(source, "site"),
        site(source, "expired", { freshness: expiring }),
        site(source, "closed", { lifecycle: "decommissioned" }),
      ],
      offers: [
        rate(source, "rate"),
        rate(source, "over", { validity: past() }),
        rate(source, "expired", { freshness: expiring }),
      ],
    });
  }
  await acceptSource(sql, LIVE, "2026-09-07T03:25:00Z");
  await acceptSource(sql, STOPPED, "2026-09-07T01:00:00Z");
}, 60_000);

const CLASSES = ["situation", "feature", "offer", "observation"] as const;
type Held = Record<RecordClass, Rec[]>;

async function archived(at: string): Promise<Held> {
  const dir = await mkdtemp(path.join(tmpdir(), "oc-archive-current-"));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const built = await buildDailyArchive(db.sql, { now: () => new Date(at), outputDir: dir });
  const held: Held = { situation: [], feature: [], offer: [], observation: [] };
  for (const cls of CLASSES)
    for await (const page of readRecordArchive(built![cls].path)) held[cls].push(...page);
  return held;
}

/** What the public lists give at `at`. */
async function listed(at: string): Promise<Held> {
  const runner = { execute: (q: string, p?: unknown[]) => db.sql.unsafe(q, p as never) as never };
  const q = { scope: "public" as const, at: new Date(at), limit: 100 };
  return {
    situation: (await listSituations(runner, q)).records,
    feature: (await listFeatures(runner, q)).records,
    offer: (await listOffers(runner, q)).records,
    observation: (await listLatestObservations(runner, registry, q)).records,
  };
}
const ids = (held: Held) =>
  Object.fromEntries(CLASSES.map((cls) => [cls, held[cls].map(({ id }) => id as string).sort()]));
/** The list names closed places, and reports nobody has confirmed yet. */
const mirrored = (held: Held): Held => ({
  ...held,
  feature: held.feature.filter((r) => r["lifecycle"] !== "decommissioned"),
  observation: held.observation.filter(
    (r) => r["evidence"] === undefined || (r["evidence"] as Rec)["state"] !== "self_reported",
  ),
});

describe("what a night's files hold", () => {
  it("is what the lists give then, in every class", async () => {
    const confirmed = await reported("e5", "corroborated", "2026-09-07T06:00:00.000Z");
    await reported("e10", "self_reported", "2026-09-07T06:00:00.000Z");
    await reported("diesel", "corroborated", expiring.expiresAt);
    const files = await archived(NIGHT);
    const [reading, ...others] = ids(files)["observation"]!.filter((id) => id !== confirmed);
    expect(reading).toContain(`oc:observation:${LIVE}:`);
    expect(others).toEqual([]);
    expect(ids(files)).toEqual({
      situation: [`oc:situation:${LIVE}:open`, `oc:situation:${LIVE}:scheduled`],
      feature: [`oc:feature:${LIVE}:site`],
      offer: [`oc:offer:${LIVE}:rate`],
      observation: [reading, confirmed].sort(),
    });
    expect(ids(files)).toEqual(ids(mirrored(await listed(NIGHT))));
    // With what speaks for the report, and without who made it.
    const report = files.observation.find(({ id }) => id === confirmed);
    expect(report).toMatchObject({
      evidence: { state: "corroborated", confidenceScore: 0.8, corroborations: 2 },
    });
    expect(JSON.stringify(files)).not.toContain("SECRET_REPORTER_KEY");
  }, 60_000);

  it("is less once the polls of a part no longer carry it, whatever the others do", async () => {
    await acceptSource(db.sql, LIVE, LATER, { offers: "2026-09-07T04:00:00Z" });
    const files = await archived(LATER);
    expect(files.offer).toEqual([]);
    expect(files.feature).toHaveLength(1);
    expect(files.observation).toHaveLength(1);
    expect(ids(files)).toEqual(ids(mirrored(await listed(LATER))));
  }, 60_000);

  it("is after a restore of the sources read since, of them what still stands, and of no other", async () => {
    await db.sql`INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
      VALUES ('database', '2026-09-06T00:00:00Z', 1, '2026-09-07T02:00:00Z', '2026-09-07T02:00:00Z')`;
    // By the backup's account this one still stands. Nobody has read it here since.
    await acceptSource(db.sql, STOPPED, "2026-09-07T01:59:00Z", {
      slowestSec: 7200,
      cadenceSec: 7200,
    });
    expect((await listed(NIGHT)).feature).toHaveLength(4);
    const confirmed = await reported("e5", "corroborated", "2026-09-07T06:00:00.000Z");
    const files = ids(await archived(NIGHT));
    expect(files).toMatchObject({
      situation: [`oc:situation:${LIVE}:open`, `oc:situation:${LIVE}:scheduled`],
      feature: [`oc:feature:${LIVE}:site`],
      offer: [`oc:offer:${LIVE}:rate`],
    });
    expect(files["observation"]).toHaveLength(2);
    expect(files["observation"]).toContain(confirmed);
  }, 60_000);
});
