/**
 * Records and a database for the outbox suites: minimal valid drafts of each
 * class (what a parser hands the write seam), a crowd report as landing a
 * claim drafts it, and a disposable PostGIS database with every migration
 * applied. Test-only.
 */
import { REVISIONED_CLASSES, runMigrations } from "@openconditions/core/server";
import { landClaim, type Registry } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  CROWD_SOURCE_ID,
  ensureObservationPartitions,
  loadRecords,
  publishSources,
  retentionClasses,
  storeEvidence,
  syncEventPublication,
  syncSources,
  writeRecord,
} from "@openconditions/storage";
import { ensurePostgis, type TestDatabase } from "@openconditions/test-database";
import {
  assertPostgisProfile,
  POSTGIS_IMAGES,
  postgisProfile,
} from "@openconditions/test-database/profile";
import postgres from "postgres";
import { GenericContainer, Wait } from "testcontainers";
import type { OutboxCursor } from "../outbox.js";

type Rec = Record<string, unknown>;

const registry: Registry = productionRegistry();
const INSTANCE = "test.local";
const FETCHED_AT = "2026-10-01T10:00:00.000Z";
export const WRITTEN_AT = "2026-10-01T10:00:05.000Z";

/** The write context of this instance at `now`. */
export const writeCtx = (now = WRITTEN_AT) => ({ registry, instanceId: INSTANCE, now });

export function source(
  id: string,
  product: "events" | "flow" | "parking",
  options: { restricted?: boolean; extrasFederate?: boolean } = {},
) {
  return {
    id,
    domain: product === "parking" ? "parking" : "roads",
    format: "datex2",
    product,
    tier: "authoritative",
    country: "NL",
    operator: "Test",
    license: "CC0-1.0",
    attribution: "Test",
    restricted: options.restricted ?? false,
    cadenceSec: 60,
    freshnessWindowSec: 600,
    ...(options.extrasFederate === undefined
      ? {}
      : {
          extrasAllow: ["situationRecordExtension"],
          extrasFederate: options.extrasFederate,
        }),
  };
}

export async function startJournalDatabase(): Promise<TestDatabase> {
  // A server of its own: the outbox fence reads the server-wide xmin horizon,
  // which another suite's open transaction on a shared server would hold back.
  const profile = postgisProfile();
  const container = await new GenericContainer(POSTGIS_IMAGES[profile])
    .withEnvironment({
      POSTGRES_DB: "conditions_test",
      POSTGRES_USER: "oc",
      POSTGRES_PASSWORD: "oc",
    })
    .withExposedPorts(5432)
    .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/, 2))
    .start();
  const url = `postgres://oc:oc@${container.getHost()}:${container.getMappedPort(5432)}/conditions_test`;
  const sql = postgres(url, { max: 4, onnotice: () => {} });
  try {
    await assertPostgisProfile(sql, profile, {
      fixture: "record-fixtures.integration.ts",
      containerId: container.getId(),
    });
    await ensurePostgis(url);
    await runMigrations(url);
    return {
      sql,
      url,
      async close() {
        try {
          await sql.end();
        } finally {
          await container.stop();
        }
      },
    };
  } catch (error) {
    try {
      await sql.end();
    } finally {
      await container.stop();
    }
    throw error;
  }
}

export async function startDatabase(): Promise<TestDatabase> {
  const db = await startJournalDatabase();
  const { sql } = db;
  try {
    await ensureObservationPartitions(sql, {
      classes: retentionClasses(registry),
      now: new Date(FETCHED_AT),
    });
    await syncSources(sql, [
      source("nl-ndw-events", "events"),
      source("nl-rws", "events"),
      source("nl-ndw-flow", "flow"),
      source("de-parking", "parking"),
    ]);
    await syncEventPublication(sql, REVISIONED_CLASSES);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
}

export async function journalSize(sql: postgres.Sql): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM conditions.federation_outbox`;
  return row?.count ?? 0;
}

/** The current maximum committed composite `(txid, seq)` cursor: a baseline
 *  any later (higher-txid) entry sorts strictly after. */
export async function journalFrontier(sql: postgres.Sql): Promise<OutboxCursor> {
  const [row] = await sql<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox o
    ORDER BY o.txid DESC, o.seq DESC
    LIMIT 1`;
  return row ? { txid: row.txid, seq: Number(row.seq) } : { txid: "0", seq: 0 };
}

/** Adds a subscription to everything. */
export async function subscribe(sql: postgres.Sql, id: string) {
  await sql`
    INSERT INTO conditions.federation_subscription
      (id, peer_id, filter, delivery_mode, created_at, updated_at)
    VALUES (${id}, ${`peer-${id}`}, '{}', 'pull', now(), now())`;
}

const provenance = (sourceId: string, recordId: string) => ({
  origin: "feed",
  sourceId,
  sourceFormat: "datex2",
  accessMode: "bulk",
  recordId,
  attribution: { provider: "Test publisher", license: "CC0-1.0" },
  privacy: { class: "authoritative" },
});

const pointAt = (lon: number, lat = 52.37) => ({
  geometry: { type: "Point", coordinates: [lon, lat] },
  extent: "point",
  geometryOrigin: "source",
  fuzziness: "exact",
});

export const situationId = (local: string, sourceId = "nl-ndw-events") =>
  `oc:situation:${sourceId}:${local}`;

/** An accident closing a carriageway: kind `incident` with a `closure` effect. */
export function incidentDraft(
  local: string,
  over: Rec & { lon?: number; sourceId?: string } = {},
): Rec {
  const { lon, sourceId = "nl-ndw-events", ...rest } = over;
  return {
    id: situationId(local, sourceId),
    class: "situation",
    kind: "incident",
    type: "accident",
    temporality: "live",
    planned: false,
    certainty: "observed",
    severity: { label: "major", source: "declared", declaredRaw: "high" },
    headline: [{ lang: "nl", text: "Ongeval" }],
    validity: { status: "active", start: "2026-10-01T09:00:00Z" },
    effects: [
      {
        id: `${local}/closure`,
        kind: "closure",
        v: 1,
        scope: "carriageway",
        applicability: { kind: "all" },
        compliance: "mandatory",
        normalization: "complete",
      },
    ],
    details: { kind: "incident", v: 1 },
    location: pointAt(lon ?? 4.9),
    provenance: provenance(sourceId, local),
    freshness: { fetchedAt: FETCHED_AT },
    ...rest,
  };
}

/** Works whose lane closure applies only during a phase: no priority. */
export function roadworksDraft(local: string, over: Rec & { lon?: number } = {}): Rec {
  return incidentDraft(local, {
    kind: "roadworks",
    type: "works",
    planned: true,
    severity: { label: "minor", source: "derived" },
    effects: [],
    details: {
      kind: "roadworks",
      v: 1,
      phases: [
        {
          id: "p1",
          validity: {
            status: "planned",
            start: "2026-10-05T20:00:00Z",
            end: "2026-10-06T05:00:00Z",
          },
          effects: [laneRestriction(local, "some_lanes_closed")],
        },
      ],
    },
    ...over,
  });
}

export function laneRestriction(local: string, vehicleImpact: string): Rec {
  return {
    id: `${local}/lane_restriction`,
    kind: "lane_restriction",
    v: 1,
    vehicleImpact,
    lanesClosed: 1,
    applicability: { kind: "all" },
    compliance: "mandatory",
    normalization: "complete",
  };
}

export const featureId = (local: string) => `oc:feature:nl-ndw-flow:${local}`;

/** An NDW measurement site with one channel per lane. */
export function featureDraft(local: string, lanes = 2): Rec {
  return {
    id: featureId(local),
    class: "feature",
    kind: "measurement_site",
    type: "traffic",
    temporality: "static",
    lifecycle: "operational",
    details: { kind: "measurement_site", v: 1, measuredProperties: ["traffic.speed"] },
    components: Array.from({ length: lanes }, (_, i) => ({
      key: `lane${i + 1}`,
      kind: "sensor_channel",
      position: { type: "Point", coordinates: [4.536, 52.0235] },
      details: { kind: "sensor_channel", v: 1, index: i + 1, property: "traffic.speed" },
    })),
    location: { ...pointAt(4.536069, 52.0235558), geometryOrigin: "site_table" },
    provenance: provenance("nl-ndw-flow", local),
    freshness: { fetchedAt: FETCHED_AT },
  };
}

export const offerId = (local: string) => `oc:offer:de-parking:${local}`;

/** A car park's day rate. */
export function offerDraft(local: string, maxPrice = "20.00"): Rec {
  return {
    id: offerId(local),
    class: "offer",
    kind: "parking_rate",
    temporality: "static",
    subject: { class: "feature", id: "oc:feature:de-parking:p1" },
    currency: "EUR",
    elements: [
      { components: [{ type: "parking_time", price: { amount: "2.50", currency: "EUR" } }] },
    ],
    minPrice: { amount: "2.50", currency: "EUR" },
    maxPrice: { amount: maxPrice, currency: "EUR" },
    validity: { status: "active" },
    location: pointAt(8.4, 49.0),
    provenance: provenance("de-parking", local),
    freshness: { fetchedAt: FETCHED_AT },
  };
}

/** A reporter's key: the landed draft carries it, the outbox must never. */
export const REPORTER_KEY = "GlQczzclqGJy6D0X9dNq8pSYKRfkCqszpEp5g3ZGlwY";

/** A crowd report of an accident, as landing a claim drafts it. */
export function crowdReportDraft(nonce: string, now = WRITTEN_AT): Rec {
  const landed = landClaim(
    registry,
    {
      claim: {
        v: 1,
        claimClass: "situation",
        kind: "incident",
        type: "accident",
        geometry: { type: "Point", coordinates: [4.9, 52.37] },
        fuzziness: "exact",
        reportedAt: now,
        nonce: `outbox-test-nonce-${nonce}`,
      },
      keyId: REPORTER_KEY,
    },
    { instanceId: INSTANCE, now, attribution: { provider: INSTANCE, license: "CC0-1.0" } },
  );
  if (!landed.ok) throw new Error(JSON.stringify(landed.issues));
  return landed.draft as Rec;
}

/** Weighs a crowd report's evidence as it was found, as the evidence recompute does. */
export async function setEvidence(
  sql: postgres.Sql,
  id: string,
  state: string,
  corroborations: number,
  expiresAt = "2026-10-01T10:30:05.000Z",
) {
  const evidence = {
    state,
    confidenceScore: 0.2 * (corroborations + 1),
    routingEligible: state !== "self_reported",
    corroborations,
  };
  await publishSources(sql, [CROWD_SOURCE_ID], async (publication) => {
    const load = async () =>
      (await loadRecords(publication.tx, CROWD_SOURCE_ID, "situation", [id])).get(id);
    const before = await load();
    await storeEvidence(
      publication,
      CROWD_SOURCE_ID,
      { situation: id, routingEligible: evidence.routingEligible },
      { ...evidence, expiresAt },
    );
    const after = await load();
    if (after === undefined) throw new Error(`${id} is not stored`);
    await publication.journal(CROWD_SOURCE_ID, "situation", [{ before, after }]);
  });
}

/** Writes a draft as this instance's own record; fails the test on anything but a write. */
export async function writeOwn(sql: postgres.Sql, draft: Rec, now = WRITTEN_AT) {
  const result = await writeRecord(sql, { draft }, writeCtx(now));
  if (result.status === "rejected") throw new Error(JSON.stringify(result.issues));
  return result;
}
