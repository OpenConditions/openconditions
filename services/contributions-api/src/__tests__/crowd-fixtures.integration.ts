/**
 * Shared fixtures for the crowd suites: situation claims, landing a signed
 * report straight through the landing seam, and seeding the feed
 * situations crowd reports are matched against and the peers' that never are.
 * Test-only: no runtime module imports this file.
 */
import {
  generateReporterKey,
  type ReporterKey,
  type SignedReport,
  type SituationClaim,
  signReport,
} from "@openconditions/contrib-core";
import {
  type Attribution,
  crowdLocalId,
  type EvidenceState,
  sealRecord,
} from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import {
  CROWD_SOURCE_ID,
  publishSources,
  tombstoneRecords,
  writeRecord,
} from "@openconditions/storage";
import { trustedClock } from "@openconditions/test-database";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type postgres from "postgres";
import { recomputeEvidence } from "../evidence/recompute.js";
import { type LandingResult, landReport } from "../landing/land.js";

type Rec = Record<string, unknown>;

export const registry = productionRegistry();
export const INSTANCE = "maps.example.org";
const PEER = "peer.example.net";
const CROWD_ATTRIBUTION: Attribution = {
  provider: `OpenConditions contributors at ${INSTANCE}`,
  license: "ODbL-1.0",
};

/** Expected id, computed independently of the HTTP response. */
export function crowdId(key: ReporterKey, nonce: string): string {
  return `oc:situation:${INSTANCE}:${crowdLocalId(key.keyId, nonce)}`;
}

/** Keep one address sequence per suite, including requests to injected servers. */
export function createEnrollment(getApp: () => FastifyInstance, prefix: string) {
  let counter = 0;
  function request(app: FastifyInstance, key: ReporterKey) {
    return app.inject({
      method: "POST",
      url: "/contrib/enroll",
      payload: { pubJwk: key.publicJwk, proof: { keyId: key.keyId } },
      remoteAddress: `${prefix}.${++counter % 250}`,
    });
  }

  async function enrollOn(app: FastifyInstance, key: ReporterKey): Promise<string> {
    const res = await request(app, key);
    if (res.statusCode !== 200)
      throw new Error(`enrollment failed (${res.statusCode}): ${res.body}`);
    const { reportingGrant } = res.json<{ reportingGrant?: string }>();
    if (!reportingGrant) throw new Error("enrollment returned no reporting grant");
    return reportingGrant;
  }

  return {
    enroll: (key: ReporterKey) => enrollOn(getApp(), key),
    enrollRaw: (key: ReporterKey): Promise<LightMyRequestResponse> => request(getApp(), key),
    enrollOn,
  };
}

/** A crowd report of an obstruction (debris on the road) at a point. */
export function situationClaim(over: Partial<SituationClaim> = {}): SituationClaim {
  return {
    v: 1,
    claimClass: "situation",
    kind: "incident",
    type: "obstruction",
    geometry: { type: "Point", coordinates: [8.4, 49] },
    fuzziness: "exact",
    reportedAt: "2026-07-12T07:59:00.000Z",
    nonce: "nonce-000000000001",
    ...over,
  } as SituationClaim;
}

export function reportAs(key: ReporterKey, claim: SituationClaim): Promise<SignedReport> {
  return signReport(registry, claim, key);
}

/** An active reporter row for a key, as enrollment leaves it. */
export async function enrollDirect(
  sql: postgres.Sql,
  key: ReporterKey,
  now: string,
  over: { alpha?: number; beta?: number } = {},
): Promise<void> {
  await sql`
    INSERT INTO conditions.reporter (key_id, pub_jwk, reputation_alpha, reputation_beta,
      entitlement_expires_at, status, created_at, last_active_at)
    VALUES (${key.keyId}, ${sql.json(key.publicJwk as never)}, ${over.alpha ?? 1},
      ${over.beta ?? 1}, ${now}::timestamptz + interval '30 days', 'active', ${now}, ${now})
    ON CONFLICT (key_id) DO NOTHING`;
}

/** Lands a signed report through the landing seam, as the route does after its checks. */
export async function landAs(
  sql: postgres.Sql,
  key: ReporterKey,
  claim: SituationClaim,
  now: string,
): Promise<LandingResult> {
  const report = await reportAs(key, claim);
  return landReport(sql, registry, report, {
    instanceId: INSTANCE,
    now,
    attribution: CROWD_ATTRIBUTION,
  });
}

/** A feed situation draft: an obstruction published by a local feed. */
export function feedSituationDraft(local: string, over: Rec = {}): Rec {
  return {
    id: `oc:situation:de-autobahn-events:${local}`,
    class: "situation",
    kind: "incident",
    type: "obstruction",
    temporality: "live",
    planned: false,
    certainty: "observed",
    severity: { label: "moderate", source: "derived" },
    validity: { status: "active", start: "2026-07-12T07:00:00Z" },
    effects: [],
    details: { kind: "incident", v: 1 },
    location: {
      geometry: { type: "Point", coordinates: [8.4, 49] },
      extent: "point",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
    provenance: {
      origin: "feed",
      sourceId: "de-autobahn-events",
      sourceFormat: "autobahn",
      accessMode: "bulk",
      recordId: local,
      attribution: { provider: "Die Autobahn GmbH", license: "DL-DE-BY-2.0" },
      privacy: { class: "authoritative" },
    },
    freshness: { fetchedAt: "2026-07-12T07:00:00.000Z" },
    ...over,
  };
}

/** Stores a local feed situation. */
export async function seedFeedSituation(
  sql: postgres.Sql,
  local: string,
  over: Rec = {},
  now = "2026-07-12T07:00:00.000Z",
): Promise<string> {
  const draft = feedSituationDraft(local, over);
  const written = await writeRecord(sql, { draft }, { registry, instanceId: INSTANCE, now });
  if (written.status === "rejected") throw new Error(JSON.stringify(written.issues));
  return draft["id"] as string;
}

/**
 * Shows a situation a peer sent, where a pull lands it: under a current grant
 * of the peer, chosen as the origin of a feed's source. Returns its id.
 */
async function receiveFromPeer(
  sql: postgres.Sql,
  draft: Rec,
  now = "2026-07-12T08:00:00.000Z",
): Promise<string> {
  const sealed = sealRecord(registry, draft, { instanceId: PEER, revision: 1, recordedAt: now });
  if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
  const record = sealed.value as Rec & { id: string; location: { geometry: object } };
  const provenance = record["provenance"] as { origin: string; sourceId: string };
  const source = provenance.sourceId;
  if (source !== CROWD_SOURCE_ID) {
    await sql`
      INSERT INTO conditions.source_authority
        (source_id, logical_id, origin, shown_origin, shown_generation, chosen_at, chosen_by)
      VALUES (${source}, ${source}, ${PEER}, ${PEER}, 1, ${now}, 'test') ON CONFLICT DO NOTHING`;
  }
  // The grant is of the test's own time.
  await trustedClock(sql);
  const geom = sql`ST_SetSRID(ST_GeomFromGeoJSON(${JSON.stringify(record.location.geometry)}), 4326)`;
  await sql`
    WITH grants AS (
      INSERT INTO conditions.peer_grant
        (origin, source_id, selection, selection_hash, grant_id, generation, epoch, terms,
         authority_generation, state, base, base_version, base_at, polled_at, cadence_sec,
         readings_until, offers_until, records_until, expires_at, shown_until)
      VALUES (${PEER}, ${source}, '{}', ${record.id}, gen_random_uuid(), 1, gen_random_uuid(), '{}',
              1, 'current', 'base', 1, ${now}, ${now}, 60, ${now}::timestamptz + interval '30 minutes',
              ${now}::timestamptz + interval '1 hour', ${now}::timestamptz + interval '1 hour',
              ${now}::timestamptz + interval '7 days', ${now}::timestamptz + interval '7 days')
      RETURNING ref, epoch
    ), records AS (
      INSERT INTO conditions.peer_record
        (class, origin, source_id, projection, record_id, epoch, version, digest, received_at,
         kind, type, domain, record_origin, geom, reach, record)
      SELECT 'situation', ${PEER}, ${source}, 'test', ${record.id}, epoch, 1, 'digest', ${now},
             ${record["kind"] as string}, ${record["type"] as string},
             ${record["domain"] as string}, ${provenance.origin}, ${geom}, ${geom},
             ${sql.json(record as never)}
        FROM grants
      RETURNING ref
    )
    INSERT INTO conditions.peer_member (grant_ref, item, position, baseline, body_version, shared_version, class)
    SELECT grants.ref, records.ref, 1, 1, 1, 1, 'situation' FROM grants, records`;
  const shown = await sql`
    SELECT 1 FROM conditions.peer_situations(${now}::timestamptz) WHERE id = ${record.id}`;
  if (shown.length !== 1) throw new Error(`${record.id} is not shown`);
  return record.id;
}

/** A crowd report of an obstruction that names no reporter, as `instance` publishes it. */
function keylessCrowdDraft(
  instance: string,
  local: string,
  coordinates: [number, number] = [8.4, 49],
): Rec {
  return feedSituationDraft(local, {
    id: `oc:situation:${instance}:${local}`,
    severity: { label: "unknown" },
    validity: { status: "active", start: "2026-07-12T07:59:00.000Z" },
    location: {
      geometry: { type: "Point", coordinates },
      extent: "point",
      geometryOrigin: "crowd_device",
      fuzziness: "exact",
    },
    provenance: {
      origin: "crowd",
      sourceId: CROWD_SOURCE_ID,
      sourceFormat: "crowd",
      accessMode: "bulk",
      recordId: local,
      attribution: {
        provider: `OpenConditions contributors at ${instance}`,
        license: "ODbL-1.0",
      },
      privacy: { class: "crowd_pseudonym" },
    },
    freshness: { fetchedAt: "2026-07-12T08:00:00.000Z", expiresAt: "2026-07-12T12:00:00.000Z" },
  });
}

interface SituationEvidence {
  evidence_state: EvidenceState | null;
  routing_eligible: boolean;
  corroborations: number;
  flagged_at: Date | null;
  tombstone_reason: string | null;
  expires_at: Date | null;
}

/** The evidence a situation row carries. */
export async function evidenceOf(sql: postgres.Sql, id: string): Promise<SituationEvidence> {
  const [row] = await sql<SituationEvidence[]>`
    SELECT evidence_state, routing_eligible, corroborations, flagged_at, tombstone_reason, expires_at
    FROM conditions.situation WHERE id = ${id}`;
  if (row === undefined) throw new Error(`no situation ${id}`);
  return row;
}

/** A fresh reporter key, enrolled at the cohort prior Beta(2, 2). */
export async function enrolledKey(sql: postgres.Sql, now: string): Promise<ReporterKey> {
  const key = await generateReporterKey();
  await enrollDirect(sql, key, now, { alpha: 2, beta: 2 });
  return key;
}

/** Shows a peer's crowd report of an obstruction at a point. */
export const seedPeerCrowdReport = (
  sql: postgres.Sql,
  local: string,
  coordinates?: [number, number],
  now?: string,
) => receiveFromPeer(sql, keylessCrowdDraft(PEER, local, coordinates), now);

/** Stores a report of this instance's whose reporter deleted their key: its evidence names nobody. */
export async function seedKeylessReport(
  sql: postgres.Sql,
  local: string,
  coordinates?: [number, number],
  now = "2026-07-12T08:00:00.000Z",
): Promise<string> {
  const draft = keylessCrowdDraft(INSTANCE, local, coordinates);
  const written = await writeRecord(sql, { draft }, { registry, instanceId: INSTANCE, now });
  if (written.status === "rejected") throw new Error(JSON.stringify(written.issues));
  const id = draft["id"] as string;
  await sql`
    INSERT INTO conditions.report_evidence
      (record_class, record_id, evidence_kind, actor_key_id, source_id, occurred_at, details)
    VALUES ('situation', ${id}, 'report', NULL, ${CROWD_SOURCE_ID}, ${now}, '{}')`;
  await recompute(sql, id, now);
  return id;
}

/** Recomputes a report's evidence in a publication of its own. */
export const recompute = (sql: postgres.Sql, id: string, now: string) =>
  publishSources(sql, [CROWD_SOURCE_ID], (publication) =>
    recomputeEvidence(publication, registry, id, now),
  );

/** Ends a crowd report for `reason` in a publication of its own. */
export const endReport = (sql: postgres.Sql, id: string, reason: string, now: string) =>
  publishSources(sql, [CROWD_SOURCE_ID], (publication) =>
    tombstoneRecords(publication, CROWD_SOURCE_ID, "situation", [id], reason, { registry, now }),
  );

/** A local crowd report of an obstruction at the base point, by a fresh reporter. */
export async function seedCrowdReport(
  sql: postgres.Sql,
  now: string,
): Promise<{ id: string; reporter: ReporterKey }> {
  const reporter = await enrolledKey(sql, now);
  const landed = await landAs(sql, reporter, situationClaim({ reportedAt: now }), now);
  return { id: landed.record.id, reporter };
}

/** Shows a feed situation read from a peer. */
export const seedFederatedFeed = (sql: postgres.Sql, local: string, location: Rec, now: string) =>
  receiveFromPeer(sql, feedSituationDraft(local, { location }), now);

export async function readPosterior(sql: postgres.Sql, keyId: string) {
  const [row] = await sql<{ alpha: number; beta: number }[]>`
    SELECT reputation_alpha AS alpha, reputation_beta AS beta
    FROM conditions.reporter WHERE key_id = ${keyId}`;
  if (!row) throw new Error(`no reporter ${keyId}`);
  return row;
}

export async function externalEvidenceCount(sql: postgres.Sql, id: string): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM conditions.report_evidence
    WHERE record_class = 'situation' AND record_id = ${id}
      AND evidence_kind IN ('official_match', 'reviewer_accept', 'reviewer_reject')`;
  return row!.n;
}
