import { observationId } from "@openconditions/model";
import {
  ensureObservationPartitions,
  retentionClasses,
  syncSources,
  writeSnapshot,
} from "@openconditions/storage";
import { createTestDatabase, type TestDatabase } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { publishSituations, writeModel } from "../pipeline/publish.js";
import { openPollAttempt, upsertSourceStatus } from "../pipeline/source-status.js";
import { registry, situationDraft } from "./helpers/situations.js";

type Rec = Record<string, unknown>;

let db: TestDatabase;
let sql: postgres.Sql;

const SOURCE = "de-autobahn-events";
const FLOW_SOURCE = "nl-ndw-flow";
const INSTANCE = "test.local";
const src = { id: SOURCE, freshnessWindowSec: 900 };
const closureId = `oc:situation:${SOURCE}:A46`;

interface JournalRow {
  record_class: string;
  record_id: string;
  operation: string;
  kind: string;
  property: string | null;
  priority: boolean;
  revision: number | null;
  tombstone_reason: string | null;
}

async function journal(recordClass = "situation"): Promise<JournalRow[]> {
  return sql<JournalRow[]>`
    SELECT record_class, record_id, operation, kind, property, priority,
           (snapshot ->> 'revision')::int AS revision, tombstone_reason
    FROM conditions.federation_outbox
    WHERE record_class = ${recordClass}
    ORDER BY seq ASC`;
}

/** One complete poll of the Autobahn feed, published as the ingest run does. */
async function poll(situations: Rec[], now: string): Promise<void> {
  const id = await openPollAttempt(sql, SOURCE, now);
  const summary = await publishSituations(sql, src, {
    situations,
    rejected: 0,
    poll: { at: now, id },
    durationMs: 1,
    now,
    model: writeModel({ registry, instanceId: INSTANCE }),
  });
  expect(summary.rejected).toEqual([]);
}

/** One flow reading of a measurement site of `source`. */
function flowReadingDraft(source: string, speed: number, at: string): Rec {
  const draft: Rec = {
    class: "observation",
    kind: "observation",
    property: "traffic.speed",
    subject: { kind: "feature", featureId: `oc:feature:${source}:s1` },
    result: { type: "quantity", value: speed, unit: "km/h" },
    phenomenonTime: { instant: at },
    aggregation: "mean",
    temporality: "live",
    location: {
      geometry: { type: "Point", coordinates: [4.9, 52.4] },
      extent: "point",
      geometryOrigin: "site_table",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: source,
      sourceFormat: "datex2",
      accessMode: "bulk",
      recordId: "s1",
      attribution: { provider: "NDW", license: "CC0-1.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: at },
  };
  draft["id"] = observationId(source, draft as Parameters<typeof observationId>[1]);
  return draft;
}

const feedProvenance = (source: string, recordId: string) => ({
  origin: "feed",
  sourceId: source,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "Test", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
});

/** A measurement site of `source`. */
function siteDraft(source: string, at: string): Rec {
  return {
    id: `oc:feature:${source}:s1`,
    class: "feature",
    kind: "measurement_site",
    type: "traffic",
    temporality: "static",
    lifecycle: "operational",
    details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
    location: {
      geometry: { type: "Point", coordinates: [4.9, 52.4] },
      extent: "point",
      geometryOrigin: "site_table",
      fuzziness: "exact",
    },
    provenance: feedProvenance(source, "s1"),
    freshness: { fetchedAt: at },
  };
}

/** A car park's day rate from `source`. */
function rateDraft(source: string, at: string): Rec {
  return {
    id: `oc:offer:${source}:r1`,
    class: "offer",
    kind: "parking_rate",
    temporality: "static",
    subject: { class: "feature", id: `oc:feature:${source}:p1` },
    currency: "EUR",
    elements: [
      { components: [{ type: "parking_time", price: { amount: "2.50", currency: "EUR" } }] },
    ],
    validity: { status: "active" },
    location: {
      geometry: { type: "Point", coordinates: [4.9, 52.4] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    provenance: feedProvenance(source, "r1"),
    freshness: { fetchedAt: at },
  };
}

/** One flow reading of an NDW measurement site, as a flow poll writes it. */
async function flowReading(speed: number, at: string): Promise<void> {
  const summary = await writeSnapshot(
    sql,
    FLOW_SOURCE,
    { observations: [flowReadingDraft(FLOW_SOURCE, speed, at)] },
    { registry, instanceId: INSTANCE, now: at, complete: true },
  );
  expect(summary.rejected).toEqual([]);
  expect(summary.observations.latest).toBe(1);
}

beforeAll(async () => {
  db = await createTestDatabase();
  sql = db.sql;
  await ensureObservationPartitions(sql, {
    classes: retentionClasses(registry),
    now: new Date("2026-09-06T10:00:00Z"),
  });
}, 120_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.federation_outbox, conditions.federation_subscription, conditions.observation_latest CASCADE`;
  // The capture journals only for a subscriber: an instance without peers
  // must not journal its feed churn. This one wants every class, and names
  // no observation property.
  await sql`
    INSERT INTO conditions.federation_subscription
      (id, peer_id, delivery_mode, created_at, updated_at)
    VALUES ('sub-capture', 'peer-capture', 'pull', now(), now())`;
});

afterAll(async () => {
  await db?.close();
}, 30_000);

async function subscribeSpeed() {
  await sql`
      INSERT INTO conditions.federation_subscription
        (id, peer_id, delivery_mode, filter, created_at, updated_at)
      VALUES ('sub-speed', 'peer-speed', 'pull',
        ${sql.json({ classes: ["observation"], properties: ["traffic.speed"] })}, now(), now())`;
}

describe("federation outbox capture through the ingest situation path", () => {
  it("journals a priority closure, skips an unchanged poll, then records its update and withdrawal", async () => {
    await poll([situationDraft("A46")], "2026-09-06T10:00:00.000Z");
    const created = await journal();
    expect(created).toEqual([
      {
        record_class: "situation",
        record_id: closureId,
        operation: "create",
        kind: "closure",
        property: null,
        priority: true,
        revision: 1,
        tombstone_reason: null,
      },
    ]);

    await poll([situationDraft("A46")], "2026-09-06T10:05:00.000Z");
    expect(await journal()).toEqual(created);

    const changed = situationDraft("A46", {
      headline: [{ lang: "de", text: "A 46 zwischen Kreuz Hilden und Haan-Ost gesperrt" }],
    });
    await poll([changed], "2026-09-06T10:10:00.000Z");
    const entries = await journal();
    expect(entries).toHaveLength(2);
    expect(entries[1]).toMatchObject({
      record_id: closureId,
      operation: "update",
      revision: 2,
      tombstone_reason: null,
    });

    await poll([], "2026-09-06T10:15:00.000Z");
    const withdrawn = await journal();
    expect(withdrawn).toHaveLength(3);
    expect(withdrawn[2]).toMatchObject({
      record_id: closureId,
      operation: "delete",
      kind: "closure",
      revision: null,
      tombstone_reason: "withdrawn",
    });
  }, 30_000);

  it("journals no flow measurement for subscribers that do not name its property", async () => {
    await flowReading(81, "2026-09-06T10:00:00.000Z");
    await flowReading(64, "2026-09-06T10:01:00.000Z");
    expect(await journal("observation")).toEqual([]);
  }, 30_000);

  it("journals a flow measurement once a subscription names its property", async () => {
    await flowReading(64, "2026-09-06T10:01:00.000Z");
    expect(await journal("observation")).toEqual([]);
    await subscribeSpeed();
    await flowReading(52, "2026-09-06T10:02:00.000Z");
    expect(await journal("observation")).toEqual([
      expect.objectContaining({
        record_class: "observation",
        operation: "update",
        kind: "observation",
        property: "traffic.speed",
      }),
    ]);
  }, 30_000);

  it("a restricted source's records never enter the federation outbox", async () => {
    await subscribeSpeed();
    const restricted = "xx-restricted-events";
    await syncSources(sql, [
      {
        id: restricted,
        domain: "roads",
        format: "datex2",
        product: "events",
        tier: "authoritative",
        operator: "Test",
        license: "NOASSERTION",
        attribution: "Test",
        restricted: true,
        cadenceSec: 60,
        freshnessWindowSec: 600,
      },
    ]);
    // The subscriptions the capture needs exist, so an empty journal is the
    // restriction's doing: one wants every class, one names the property.
    const [wants] = await sql<
      { situation: boolean; feature: boolean; offer: boolean; speed: boolean }[]
    >`
      SELECT conditions.federation_wants('situation') AS situation,
             conditions.federation_wants('feature') AS feature,
             conditions.federation_wants('offer') AS offer,
             EXISTS (SELECT 1 FROM conditions.federation_subscription
                      WHERE filter -> 'properties' ? 'traffic.speed') AS speed`;
    expect(wants).toEqual({ situation: true, feature: true, offer: true, speed: true });

    const at = "2026-09-06T10:20:00.000Z";
    const journalOf = async (source: string) => {
      const summary = await writeSnapshot(
        sql,
        source,
        {
          situations: [situationDraft("R1", {}, source)],
          features: [siteDraft(source, at)],
          offers: [rateDraft(source, at)],
          observations: [flowReadingDraft(source, 70, at)],
        },
        { registry, instanceId: INSTANCE, now: at, complete: true },
      );
      expect(summary.rejected).toEqual([]);
      const rows = await sql<{ record_class: string }[]>`
        SELECT record_class FROM conditions.federation_outbox
         WHERE record_id LIKE ${`%:${source}:%`} ORDER BY record_class`;
      return rows.map((r) => r.record_class);
    };
    // A source the catalogue does not restrict journals every class...
    expect(await journalOf("xx-open-events")).toEqual([
      "feature",
      "observation",
      "offer",
      "situation",
    ]);
    // ...and the restricted one none.
    expect(await journalOf(restricted)).toEqual([]);
  }, 30_000);
});

describe("source liveness through the ingest poll status", () => {
  const LIVE = "xx-live-events";

  it("journals a successful poll after its changes, for a subscriber asking for it", async () => {
    await syncSources(sql, [
      {
        id: LIVE,
        domain: "roads",
        format: "datex2",
        product: "events",
        tier: "authoritative",
        operator: "Test",
        license: "CC0-1.0",
        attribution: "Test",
        restricted: false,
        cadenceSec: 60,
        freshnessWindowSec: 600,
      },
    ]);
    const entries = () =>
      sql<{ operation: string; record_id: string; txid: string }[]>`
        SELECT operation, record_id, txid::text AS txid FROM conditions.federation_outbox
         WHERE record_id = ${LIVE} OR record_id LIKE ${`%:${LIVE}:%`} ORDER BY txid, seq`;
    const at = "2026-09-06T11:00:00.000Z";
    await upsertSourceStatus(sql, LIVE, { freshnessWindowSec: 600, outcome: "success" });
    expect(await entries()).toEqual([]);

    await sql`
      INSERT INTO conditions.federation_subscription
        (id, peer_id, delivery_mode, filter, created_at, updated_at)
      VALUES ('sub-live', 'peer-live', 'pull',
        ${sql.json({ classes: ["observation", "situation"], properties: ["traffic.speed"], sourceLiveness: true })},
        now(), now())`;
    await upsertSourceStatus(sql, LIVE, { freshnessWindowSec: 600, outcome: "error", error: "x" });
    expect(await entries()).toEqual([]);

    const id = await openPollAttempt(sql, LIVE, at);
    await publishSituations(
      sql,
      { id: LIVE, freshnessWindowSec: 600 },
      {
        situations: [situationDraft("L1", {}, LIVE)],
        rejected: 0,
        poll: { at, id },
        durationMs: 1,
        now: at,
        model: writeModel({ registry, instanceId: INSTANCE }),
      },
    );
    const journalled = await entries();
    expect(journalled.map((e) => [e.operation, e.record_id])).toEqual([
      ["create", `oc:situation:${LIVE}:L1`],
      ["liveness", LIVE],
    ]);
    expect(journalled[1]!.txid).toBe(journalled[0]!.txid);
  }, 30_000);
});
