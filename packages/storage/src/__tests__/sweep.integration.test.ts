import { sealRecord } from "@openconditions/model";
import { productionRegistry } from "@openconditions/model-registry";
import postgres from "postgres";
import { beforeEach, describe, expect, it } from "vitest";
import { REPORTER_RETENTION_MONTHS, type SweepOptions, sweepRecords } from "../sweep.js";
import { writeRecord } from "../write-record.js";
import { writeSnapshot } from "../write-records.js";
import { expectAdvisoryWait } from "./advisory-wait.integration.js";
import {
  FETCHED_AT,
  featureDraft,
  firePixel,
  observationDraft,
  offerDraft,
  situationDraft,
} from "./drafts.js";
import { nodesOf, type PlanNode } from "./explain-plan.js";
import { useStorageDatabase } from "./storage-database.integration.js";

let dbUrl: string;
let sql: postgres.Sql;
const registry = productionRegistry();
const T0 = "2026-10-01T10:00:05.000Z";
const LATER = "2026-10-01T12:00:00.000Z";
const write = { registry, instanceId: "test.local", now: T0 };
const sweep = (now: string, over: Partial<SweepOptions> = {}) =>
  sweepRecords(sql, { ...write, now, maxAgeSec: 3600, historyDays: 90, ...over });

useStorageDatabase(registry, T0, (db) => {
  sql = db.sql;
  dbUrl = db.url;
});

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer, conditions.observation_latest,
    conditions.source_status, conditions.reporter, conditions.report_evidence,
    conditions.spent_token, conditions.federation_tombstone CASCADE`;
});

/** A reporter last enrolled at `at`, its entitlement ending `entitledFor` later. */
async function reporterActive(key: string, at: string, entitledFor = "1 day") {
  await sql`INSERT INTO conditions.reporter (key_id, pub_jwk, reputation_alpha, reputation_beta,
      entitlement_expires_at, created_at, last_active_at)
    VALUES (${key}, '{}'::jsonb, 1, 1, ${at}::timestamptz + ${entitledFor}::interval, ${at}, ${at})`;
}

/** The source polled successfully at `at`. */
async function polled(source: string, at: string, slowestCadenceSec = 60) {
  await sql`INSERT INTO conditions.source_status
      (source, last_success_at, accepted_finished_at, accepted_cadence_sec,
       accepted_slowest_cadence_sec, accepted_freshness_window_sec)
    VALUES (${source}, ${at}, ${at}, 60, ${slowestCadenceSec}, 900)`;
}

async function state(id: string) {
  const [row] = await sql`SELECT tombstone_reason, revision FROM conditions.situation
    WHERE id = ${id}`;
  return row;
}

function onDemand(draft: Record<string, unknown>) {
  return {
    ...draft,
    provenance: { ...(draft["provenance"] as object), accessMode: "on_demand" },
    freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T10:15:00Z" },
  };
}

describe("sweepRecords", () => {
  it("tombstones a record once its own expiry passes, and leaves an ended one its source still publishes", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      {
        situations: [
          situationDraft("exp", {
            freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T11:00:00Z" },
          }),
          situationDraft("ended", {
            validity: {
              status: "ended",
              start: "2026-10-01T08:00:00Z",
              end: "2026-10-01T09:00:00Z",
            },
          }),
        ],
      },
      { ...write, complete: true },
    );
    expect(await sweep(LATER)).toMatchObject({ expired: 1, orphaned: 0 });
    expect(await state("oc:situation:nl-ndw-events:exp")).toEqual({
      tombstone_reason: "expired",
      revision: 2,
    });
    expect(await state("oc:situation:nl-ndw-events:ended")).toEqual({
      tombstone_reason: null,
      revision: 1,
    });
    const [revision] = await sql`SELECT change_kinds FROM conditions.situation_revision
      WHERE situation_id = 'oc:situation:nl-ndw-events:exp' AND revision = 2`;
    expect(revision).toEqual({ change_kinds: ["tombstoned"] });
  });

  it("expires local and peer records together, advancing only the local revision", async () => {
    const draft = situationDraft("peer-exp", {
      freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T11:00:00Z" },
    });
    const sealed = sealRecord(registry, draft, {
      instanceId: "peer.example",
      revision: 4,
      recordedAt: FETCHED_AT,
    });
    if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
    const copy = {
      ...sealed.value,
      provenance: {
        ...(sealed.value["provenance"] as object),
        originChain: [
          { instanceId: "peer.example", viaPeer: "peer.example", receivedAt: FETCHED_AT },
        ],
      },
    };
    expect((await writeRecord(sql, { stored: copy }, write)).status).toBe("created");
    const local = situationDraft("local-exp", { freshness: draft["freshness"] });
    expect((await writeRecord(sql, { draft: local }, write)).status).toBe("created");
    expect(await sweep(LATER)).toMatchObject({ expired: 2 });
    expect(await state(local["id"] as string)).toEqual({
      tombstone_reason: "expired",
      revision: 2,
    });
    const [row] = await sql`
      SELECT tombstone_reason, revision, recorded_at, record ->> 'revision' AS stated
        FROM conditions.situation WHERE id = ${draft["id"] as string}`;
    expect(row).toEqual({
      tombstone_reason: "expired",
      revision: 4,
      recorded_at: new Date(FETCHED_AT),
      stated: "4",
    });
    const history = await sql`SELECT revision FROM conditions.situation_revision
      WHERE situation_id = ${draft["id"] as string}`;
    expect(history).toEqual([{ revision: 4 }]);
  });

  it("tombstones the feed records of a source that stopped polling, not crowd or peer records", async () => {
    await polled("nl-ndw-events", "2026-10-01T09:00:00Z");
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("old")] },
      { ...write, complete: true },
    );
    const crowd = situationDraft("c1", {
      id: "oc:situation:test.local:c1",
      provenance: {
        origin: "crowd",
        sourceId: "crowd",
        sourceFormat: "crowd",
        accessMode: "bulk",
        recordId: "c1",
        attribution: { provider: "OpenConditions contributors", license: "CC0-1.0" },
        privacy: { class: "crowd_pseudonym" },
      },
    });
    await writeRecord(sql, { draft: crowd }, write);
    expect(await sweep(LATER)).toMatchObject({ orphaned: 1 });
    expect(await state("oc:situation:nl-ndw-events:old")).toMatchObject({
      tombstone_reason: "expired",
    });
    expect(await state("oc:situation:test.local:c1")).toMatchObject({ tombstone_reason: null });
  });

  it("keeps the records of a source that is still polling", async () => {
    await polled("nl-ndw-events", "2026-10-01T11:30:00Z");
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("live")] },
      { ...write, complete: true },
    );
    expect(await sweep(LATER)).toEqual({
      expired: 0,
      orphaned: 0,
      lapsed: 0,
      purged: 0,
      dropped: 0,
      crowdExpired: 0,
      transient: 0,
      reporters: 0,
      tokenQuotas: 0,
      spentTokens: 0,
      federationTombstones: 0,
      busy: 0,
    });
  });

  it("keeps the records of a source whose poll is still running, however long it runs", async () => {
    await sql`TRUNCATE conditions.source_poll_attempt, conditions.ingest_role_lease`;
    await polled("nl-ndw-events", "2026-10-01T09:00:00Z");
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("publishing")] },
      { ...write, complete: true },
    );
    await sql`
      INSERT INTO conditions.ingest_role_lease
        (role, incarnation, holder, compatibility, acquired_at, expires_at)
      VALUES ('primary', 1, 'test', 'test', now(), now() + interval '1 hour')`;
    // A first publish that has been writing since 10:30.
    const [attempt] = await sql<{ id: string }[]>`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, outcome, network_validated, role, incarnation)
      VALUES ('nl-ndw-events', '2026-10-01T10:30:00Z', 'running', false, 'primary', 1)
      RETURNING id`;
    expect(await sweep(LATER)).toMatchObject({ orphaned: 0 });
    expect(await state("oc:situation:nl-ndw-events:publishing")).toMatchObject({
      tombstone_reason: null,
    });
    // The poll ended without success: the source has stopped, and its records go.
    await sql`UPDATE conditions.source_poll_attempt SET outcome = 'failed', finished_at = now()
      WHERE id = ${attempt!.id}`;
    expect(await sweep(LATER)).toMatchObject({ orphaned: 1 });
  });

  it("does not take the open attempt of a process that is gone for a running poll", async () => {
    await sql`TRUNCATE conditions.source_poll_attempt, conditions.ingest_role_lease`;
    await polled("nl-ndw-events", "2026-10-01T09:00:00Z");
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("abandoned")] },
      { ...write, complete: true },
    );
    await sql`
      INSERT INTO conditions.ingest_role_lease
        (role, incarnation, holder, compatibility, acquired_at, expires_at)
      VALUES ('primary', 2, 'successor', 'test', now(), now() + interval '1 hour')`;
    await sql`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, outcome, network_validated, role, incarnation)
      VALUES ('nl-ndw-events', '2026-10-01T10:30:00Z', 'running', false, 'primary', 1)`;
    expect(await sweep(LATER)).toMatchObject({ orphaned: 1 });
  });

  it("keeps a source's records for twice the slowest interval its last success was accepted at", async () => {
    await sql`TRUNCATE conditions.source_poll_attempt`;
    // A daily snapshot beside a role polled every minute; the source is in no catalogue any more.
    await polled("nl-ndw-events", "2026-10-01T09:00:00Z", 86_400);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("daily")] },
      { ...write, complete: true },
    );
    // A later failure under a longer window moves nothing: only a success does.
    await sql`
      INSERT INTO conditions.source_poll_attempt
        (source, attempted_at, finished_at, outcome, network_validated, cadence_sec,
         slowest_cadence_sec, freshness_window_sec)
      VALUES ('nl-ndw-events', '2026-10-01T11:30:00Z', now(), 'failed', false, 604800, 604800, 604800)`;
    expect(await sweep("2026-10-03T08:59:00Z")).toMatchObject({ orphaned: 0 });
    expect(await sweep("2026-10-03T09:01:00Z")).toMatchObject({ orphaned: 1 });
  });

  it("ends nothing once the caller may not any more", async () => {
    await polled("nl-ndw-events", "2026-10-01T09:00:00Z");
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("guarded")] },
      { ...write, complete: true },
    );
    const guard = async () => {
      throw new Error("the role is gone");
    };
    await expect(sweep(LATER, { guard })).rejects.toThrow("the role is gone");
    expect(await state("oc:situation:nl-ndw-events:guarded")).toMatchObject({
      tombstone_reason: null,
    });
  });

  it("deletes on-demand rows at expiry, records and series alike", async () => {
    await polled("nl-ndw-events", LATER);
    await polled("nl-ndw-flow", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [onDemand(situationDraft("od"))] },
      { ...write, complete: true },
    );
    await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        features: [onDemand(featureDraft("withdrawn"))],
        observations: [
          onDemand(
            observationDraft(
              "traffic.speed",
              { type: "quantity", value: 50, unit: "km/h" },
              { at: "2026-10-01T10:00:00Z" },
            ),
          ),
        ],
      },
      { ...write, complete: true },
    );
    // The feature pass must find a source whose only expired cache row is a tombstone.
    await sql`UPDATE conditions.feature SET tombstoned_at = ${T0}, tombstone_reason = 'withdrawn'`;
    expect(await sweep(LATER)).toMatchObject({ dropped: 3, expired: 0 });
  });

  it("uses both partial indexes on a quiet register and scans it once on mass expiry", async () => {
    await polled("reg", LATER);
    await sql`INSERT INTO conditions.feature (publication_version, selection_version, deadline_version,
        id, record, canonical_id, kind, domain, temporality,
        source_id, source_record_id, origin, access_mode, privacy_class, instance_id, revision,
        recorded_at, content_hash, fetched_at, lifecycle)
      SELECT 1, 1, 1, 'f' || n, '{}', 'f' || n, 'parking_site', 'parking', 'static',
             'reg', n::text, 'feed', 'bulk', 'authoritative', ${write.instanceId}, 1,
             ${T0}, 'h', ${T0}, 'operational' FROM generate_series(1, 4096) n`;
    await sql`ANALYZE conditions.feature`;
    const queries: string[] = [];
    const traced = postgres(dbUrl, {
      max: 1,
      onnotice: () => {},
      debug: (_, query) => queries.push(query),
    });
    try {
      await sweepRecords(traced, { ...write, now: LATER, maxAgeSec: 3600, historyDays: 90 });
    } finally {
      await traced.end();
    }
    const discovery = queries.find(
      (query) => query.includes("conditions.feature ") && query.includes("'on_demand'"),
    );
    if (!discovery) throw new Error("expected on-demand feature discovery");
    const plan = async () => {
      const [row] = await sql.unsafe<{ "QUERY PLAN": { Plan: PlanNode }[] }[]>(
        `EXPLAIN (FORMAT JSON) ${discovery}`,
        [LATER],
      );
      return nodesOf(row!["QUERY PLAN"][0]!.Plan);
    };
    expect((await plan()).map((node) => node["Index Name"])).toEqual(
      expect.arrayContaining(["feature_expires_at_idx", "feature_tombstoned_at_idx"]),
    );

    // Alternate live rows and tombstones so separate scans would visit the same heap pages.
    await sql`UPDATE conditions.feature SET access_mode = 'on_demand', expires_at = ${T0},
      tombstoned_at = CASE WHEN source_record_id::int % 2 = 0 THEN ${T0}::timestamptz END,
      tombstone_reason = CASE WHEN source_record_id::int % 2 = 0 THEN 'withdrawn' END`;
    await sql`ANALYZE conditions.feature`;
    expect((await plan()).filter((node) => node["Relation Name"] === "feature")).toHaveLength(1);
  });

  it("counts a busy source once across live and tombstoned offers and rechecks expiry after locking", async () => {
    await polled("de-parking", LATER);
    const offers = [onDemand(offerDraft("live")), onDemand(offerDraft("withdrawn"))];
    await writeSnapshot(sql, "de-parking", { offers }, { ...write, complete: true });
    await sql`UPDATE conditions.offer SET tombstoned_at = ${T0}, tombstone_reason = 'withdrawn'
      WHERE source_record_id = 'withdrawn'`;
    const poll = await sql.reserve();
    const maintenance = postgres(dbUrl, { max: 1, connection: { lock_timeout: 200 } });
    try {
      await poll`BEGIN`;
      await poll`SELECT pg_advisory_xact_lock(hashtext('de-parking'))`;
      const busy = await sweepRecords(maintenance, {
        ...write,
        now: LATER,
        maxAgeSec: 3600,
        historyDays: 90,
      });
      expect(busy).toMatchObject({ dropped: 0, busy: 1 });
      const swept = sweep(LATER);
      try {
        await expectAdvisoryWait(poll);
        await poll`UPDATE conditions.offer SET expires_at = ${LATER} WHERE source_record_id = 'live'`;
      } finally {
        await poll`COMMIT`;
        await swept;
      }
      expect(await swept).toMatchObject({ dropped: 1, busy: 0 });
      expect(await sql`SELECT source_record_id FROM conditions.offer`).toEqual([
        { source_record_id: "live" },
      ]);
    } finally {
      await poll`ROLLBACK`;
      poll.release();
      await maintenance.end();
    }
  });

  it("deletes a bulk transient series once its reading expired, and keeps other expired series", async () => {
    await polled("nasa-firms-viirs-fires", LATER);
    await polled("nl-ndw-flow", LATER);
    await writeSnapshot(
      sql,
      "nasa-firms-viirs-fires",
      {
        observations: [
          // Acquired three days and more before LATER: expired at 09:00.
          firePixel(-120.5, 38.25, "2026-09-28T09:00:00Z"),
          firePixel(-120.6, 38.3, "2026-10-01T09:00:00Z"),
        ],
      },
      { ...write, complete: true },
    );
    await writeSnapshot(
      sql,
      "nl-ndw-flow",
      {
        observations: [
          observationDraft(
            "traffic.speed",
            { type: "quantity", value: 50, unit: "km/h" },
            {
              at: "2026-10-01T10:00:00Z",
              freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T10:15:00Z" },
            },
          ),
        ],
      },
      { ...write, complete: true },
    );
    expect(await sweep(LATER)).toMatchObject({ transient: 1, dropped: 0 });
    const rows = await sql`SELECT property, effective_from FROM conditions.observation_latest
      ORDER BY property, effective_from`;
    expect(rows).toEqual([
      { property: "fire.frp", effective_from: new Date("2026-10-01T09:00:00Z") },
      { property: "traffic.speed", effective_from: new Date("2026-10-01T10:00:00Z") },
    ]);
  });

  it("purges a record tombstoned longer ago than the history window, with its revisions", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("gone")] },
      { ...write, complete: true },
    );
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [] },
      { ...write, now: LATER, complete: true },
    );
    expect(await sweep("2026-11-01T00:00:00Z", { maxAgeSec: 1e9 })).toMatchObject({ purged: 0 });
    expect(await sweep("2027-01-05T00:00:00Z", { maxAgeSec: 1e9 })).toMatchObject({ purged: 1 });
    const [revisionsRow] =
      await sql`SELECT count(*)::int AS revisions FROM conditions.situation_revision`;
    expect(revisionsRow?.["revisions"]).toBe(0);
  });

  it("purges a record's graph bindings with it", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("gone")] },
      { ...write, complete: true },
    );
    await sql`INSERT INTO conditions.record_binding (record_class, record_id, effect_id, status,
        direction_mode, resolver_version, geom_hash, record_revision, bound_at)
      VALUES ('situation', 'oc:situation:nl-ndw-events:gone', '', 'exact', 'single', 'v', 'h', 1, now())`;
    await sql`INSERT INTO conditions.record_segment (record_class, record_id, effect_id, seq,
        segment_id, way_id, dir, start_fraction, end_fraction)
      VALUES ('situation', 'oc:situation:nl-ndw-events:gone', '', 0, '1:f', 1, 'f', 0, 1)`;
    await sql`UPDATE conditions.situation SET tombstoned_at = '2026-06-01T00:00:00Z',
      tombstone_reason = 'withdrawn'`;
    expect(await sweep(LATER)).toMatchObject({ purged: 1 });
    expect(await sql`SELECT 1 FROM conditions.record_binding`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM conditions.record_segment`).toHaveLength(0);
  });

  it("purges a record's crowd evidence and votes with it", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      { situations: [situationDraft("voted")] },
      { ...write, complete: true },
    );
    const id = "oc:situation:nl-ndw-events:voted";
    await reporterActive("k", LATER);
    await sql`INSERT INTO conditions.report_evidence
        (record_class, record_id, evidence_kind, actor_key_id, occurred_at)
      VALUES ('situation', ${id}, 'confirm', 'k', now())`;
    await sql`INSERT INTO conditions.sub_claim
        (id, subject_class, subject_id, claim_type, key_id, signature, created_at)
      VALUES ('s1', 'situation', ${id}, 'confirm', 'k', 'sig', now())`;
    await sql`UPDATE conditions.situation SET tombstoned_at = '2026-06-01T00:00:00Z',
      tombstone_reason = 'withdrawn'`;
    expect(await sweep(LATER)).toMatchObject({ purged: 1 });
    expect(await sql`SELECT 1 FROM conditions.report_evidence`).toHaveLength(0);
    expect(await sql`SELECT 1 FROM conditions.sub_claim`).toHaveLength(0);
  });

  it("waits for a poll of the source before purging or dropping its rows", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      {
        situations: [
          situationDraft("gone"),
          {
            ...situationDraft("od"),
            provenance: {
              ...(situationDraft("od")["provenance"] as object),
              accessMode: "on_demand",
            },
            freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T10:15:00Z" },
          },
        ],
      },
      { ...write, complete: true },
    );
    await sql`UPDATE conditions.situation SET tombstoned_at = '2026-06-01T00:00:00Z',
      tombstone_reason = 'withdrawn' WHERE id = 'oc:situation:nl-ndw-events:gone'`;
    const poll = await sql.reserve();
    try {
      await poll`SELECT pg_advisory_lock(hashtext('nl-ndw-events'))`;
      const swept = sweep(LATER);
      try {
        await expectAdvisoryWait(poll);
        const [heldRow] = await sql`SELECT count(*)::int AS held FROM conditions.situation`;
        expect(heldRow?.["held"]).toBe(2);
      } finally {
        await poll`SELECT pg_advisory_unlock(hashtext('nl-ndw-events'))`;
        await swept;
      }
      expect(await swept).toMatchObject({ purged: 1, dropped: 1 });
    } finally {
      poll.release();
    }
  });

  it("leaves a source whose lock is held past lock_timeout to the next sweep", async () => {
    await polled("nl-ndw-events", LATER);
    await writeSnapshot(
      sql,
      "nl-ndw-events",
      {
        situations: [
          situationDraft("exp", {
            freshness: { fetchedAt: FETCHED_AT, expiresAt: "2026-10-01T11:00:00Z" },
          }),
        ],
      },
      { ...write, complete: true },
    );
    const maintenance = postgres(dbUrl, {
      max: 1,
      onnotice: () => {},
      connection: { lock_timeout: 200 },
    });
    const poll = await sql.reserve();
    try {
      await poll`SELECT pg_advisory_lock(hashtext('nl-ndw-events'))`;
      const busy = await sweepRecords(maintenance, {
        ...write,
        now: LATER,
        maxAgeSec: 3600,
        historyDays: 90,
      });
      expect(busy).toMatchObject({ expired: 0, busy: 1 });
      expect(await state("oc:situation:nl-ndw-events:exp")).toMatchObject({
        tombstone_reason: null,
      });
    } finally {
      try {
        await poll`SELECT pg_advisory_unlock(hashtext('nl-ndw-events'))`;
      } finally {
        poll.release();
        await maintenance.end();
      }
    }
    expect(await sweep(LATER)).toMatchObject({ expired: 1, busy: 0 });
  });
});

describe("sweepRecords retention", () => {
  const keys = async () =>
    (await sql<{ key_id: string }[]>`SELECT key_id FROM conditions.reporter ORDER BY key_id`).map(
      (r) => r.key_id,
    );

  it(`deletes a reporter once its activity and entitlement are both ${REPORTER_RETENTION_MONTHS} months old`, async () => {
    // LATER is 2026-10-01T12:00Z, so the cutoff is 2025-10-01T12:00Z.
    await reporterActive("stale", "2025-09-01T00:00:00Z");
    await reporterActive("entitled-since", "2025-09-01T00:00:00Z", "2 months");
    await reporterActive("active-since", "2026-09-01T00:00:00Z", "-20 months");
    await reporterActive("at-cutoff", "2025-10-01T12:00:00Z", "0 days");
    await reporterActive("recent", "2026-09-30T00:00:00Z");
    expect(await sweep(LATER)).toMatchObject({ reporters: 1, busy: 0 });
    expect(await keys()).toEqual(["active-since", "at-cutoff", "entitled-since", "recent"]);
  });

  it("takes a deleted reporter's votes, refusals and quotas, and keeps its evidence keyless", async () => {
    await reporterActive("stale", "2025-09-01T00:00:00Z");
    await reporterActive("recent", "2026-09-30T00:00:00Z");
    for (const key of ["stale", "recent"]) {
      await sql`INSERT INTO conditions.sub_claim
          (id, subject_class, subject_id, claim_type, key_id, signature, created_at)
        VALUES (${`s-${key}`}, 'situation', 'subj', 'confirm', ${key}, 'sig', now())`;
      await sql`INSERT INTO conditions.report_refusal (actor_key_id, cell, occurred_at)
        VALUES (${key}, 'cell', now())`;
      await sql`INSERT INTO conditions.token_quota (key_id, epoch, issued)
        VALUES (${key}, '2026-10-01', 1)`;
      await sql`INSERT INTO conditions.report_evidence
          (record_class, record_id, evidence_kind, actor_key_id, occurred_at)
        VALUES ('situation', 'subj', 'confirm', ${key}, now())`;
    }
    expect(await sweep(LATER)).toMatchObject({ reporters: 1, tokenQuotas: 0 });
    expect(await sql`SELECT key_id FROM conditions.sub_claim`).toEqual([{ key_id: "recent" }]);
    expect(await sql`SELECT actor_key_id FROM conditions.report_refusal`).toEqual([
      { actor_key_id: "recent" },
    ]);
    expect(await sql`SELECT key_id FROM conditions.token_quota`).toEqual([{ key_id: "recent" }]);
    expect(
      await sql`SELECT actor_key_id FROM conditions.report_evidence
        ORDER BY actor_key_id NULLS FIRST`,
    ).toEqual([{ actor_key_id: null }, { actor_key_id: "recent" }]);
  });

  it("prunes batches of superseded evidence only beyond admission plus clock skew", async () => {
    await reporterActive("active", LATER);
    await sql`INSERT INTO conditions.report_evidence
      (record_class,record_id,evidence_kind,actor_key_id,occurred_at)
      SELECT 'observation', 'old-' || i, 'report', 'active', ${LATER}::timestamptz - interval '24 hours 5 minutes 1 second'
        FROM generate_series(1,501) i`;
    await sql`INSERT INTO conditions.report_evidence
      (record_class,record_id,evidence_kind,actor_key_id,occurred_at)
      VALUES ('observation','boundary','report','active',${LATER}::timestamptz - interval '24 hours 5 minutes')`;
    await sweep(LATER, { historyDays: 1 });
    expect(await sql`SELECT record_id FROM conditions.report_evidence`).toEqual([
      { record_id: "boundary" },
    ]);
  });

  it("deletes the token quotas of an ended UTC day and keeps today's and other epochs", async () => {
    await reporterActive("recent", "2026-09-30T00:00:00Z");
    for (const epoch of ["2026-09-29", "2026-09-30", "2026-10-01", "epoch-42"]) {
      await sql`INSERT INTO conditions.token_quota (key_id, epoch, issued)
        VALUES ('recent', ${epoch}, 1)`;
    }
    // Still 2026-09-30 in UTC-10, already 2026-10-01 in UTC: the epoch is a UTC day.
    expect(await sweep("2026-09-30T20:00:00-10:00")).toMatchObject({ tokenQuotas: 2 });
    expect(
      (await sql<{ epoch: string }[]>`SELECT epoch FROM conditions.token_quota ORDER BY epoch`).map(
        (r) => r.epoch,
      ),
    ).toEqual(["2026-10-01", "epoch-42"]);
  });

  it("deletes spent tokens a day past their expiry and erasure facts past theirs", async () => {
    // A day's margin: a contributions service whose clock runs behind would
    // still redeem a token whose row went at its expiry.
    await sql`INSERT INTO conditions.spent_token (token_hash, purpose, spent_at, expires_at)
      VALUES ('gone', 'report:-:2026-09-01', '2026-09-01T00:00:00Z', '2026-09-30T11:59:59Z'),
             ('kept', 'report:-:2026-09-01', '2026-09-01T00:00:00Z', '2026-09-30T12:00:00Z')`;
    await sql`INSERT INTO conditions.federation_tombstone
        (record_id_hash, peer_instance_id, reason, tombstoned_at, expires_at)
      VALUES ('gone', '', 'rights_revoked', '2026-08-01T00:00:00Z', '2026-08-31T00:00:00Z'),
             ('gone', 'peer.example', 'rights_revoked', '2026-08-01T00:00:00Z', '2026-08-31T00:00:00Z'),
             ('kept', '', 'rights_revoked', '2026-09-30T00:00:00Z', '2026-10-30T00:00:00Z')`;
    expect(await sweep(LATER)).toMatchObject({ spentTokens: 1, federationTombstones: 2 });
    expect(await sql`SELECT token_hash FROM conditions.spent_token`).toEqual([
      { token_hash: "kept" },
    ]);
    expect(await sql`SELECT record_id_hash FROM conditions.federation_tombstone`).toEqual([
      { record_id_hash: "kept" },
    ]);
  });

  it("deletes in batches until nothing is left", async () => {
    await sql`INSERT INTO conditions.spent_token (token_hash, purpose, spent_at, expires_at)
      SELECT 'expired-' || n, 'report:-:2026-09-01', '2026-09-01T00:00:00Z',
             '2026-09-02T00:00:00Z'
      FROM generate_series(1, 1201) n`;
    expect(await sweep(LATER)).toMatchObject({ spentTokens: 1201 });
    expect(await sql`SELECT 1 FROM conditions.spent_token`).toHaveLength(0);
  });

  it("leaves a reporter another transaction holds to the next sweep", async () => {
    await reporterActive("held", "2025-09-01T00:00:00Z");
    await reporterActive("stale", "2025-08-01T00:00:00Z");
    const enrolment = await sql.reserve();
    try {
      await enrolment`BEGIN`;
      await enrolment`SELECT 1 FROM conditions.reporter WHERE key_id = 'held' FOR UPDATE`;
      expect(await sweep(LATER)).toMatchObject({ reporters: 1, busy: 0 });
      expect(await keys()).toEqual(["held"]);
    } finally {
      await enrolment`ROLLBACK`;
      enrolment.release();
    }
    expect(await sweep(LATER)).toMatchObject({ reporters: 1 });
    expect(await keys()).toEqual([]);
  });

  it("takes the crowd lock before the reporter row lock and deletes in the same transaction", async () => {
    await reporterActive("stale", "2025-09-01T00:00:00Z");
    const statements: string[] = [];
    const maintenance = postgres(dbUrl, {
      max: 1,
      onnotice: () => {},
      debug: (_, query) => statements.push(query.trim().replace(/\s+/g, " ")),
    });
    try {
      const counts = await sweepRecords(maintenance, {
        ...write,
        now: LATER,
        maxAgeSec: 3600,
        historyDays: 90,
      });
      expect(counts).toMatchObject({ reporters: 1, busy: 0 });
      const deletion = statements.findIndex((query) =>
        query.startsWith("DELETE FROM conditions.reporter "),
      );
      expect(deletion).toBeGreaterThanOrEqual(3);
      expect(statements.slice(deletion - 3, deletion + 2)).toEqual([
        expect.stringMatching(/^begin$/i),
        expect.stringMatching(/^SELECT pg_advisory_xact_lock\(s\.key\) FROM/),
        expect.stringMatching(/^SELECT key_id FROM conditions\.reporter .*FOR UPDATE SKIP LOCKED$/),
        expect.stringMatching(/^DELETE FROM conditions\.reporter WHERE key_id = ANY/),
        expect.stringMatching(/^commit$/i),
      ]);
      expect(await keys()).toEqual([]);
    } finally {
      await maintenance.end();
    }
  });

  it("waits for a landing holding the crowd's lock before sweeping crowd data", async () => {
    await reporterActive("stale", "2025-09-01T00:00:00Z");
    const landing = await sql.reserve();
    try {
      await landing`BEGIN`;
      await landing`SELECT pg_advisory_xact_lock(hashtext('crowd'))`;
      const swept = sweep(LATER);
      try {
        await expectAdvisoryWait(landing);
        expect(await keys()).toEqual(["stale"]);
      } finally {
        await landing`COMMIT`;
        await swept;
      }
      expect(await swept).toMatchObject({ reporters: 1, busy: 0 });
      expect(await keys()).toEqual([]);
    } finally {
      await landing`ROLLBACK`;
      landing.release();
    }
  });

  it("leaves the reporters to the next sweep while a landing holds the crowd's lock past lock_timeout", async () => {
    await reporterActive("stale", "2025-09-01T00:00:00Z");
    const maintenance = postgres(dbUrl, {
      max: 1,
      onnotice: () => {},
      connection: { lock_timeout: 200 },
    });
    const landing = await sql.reserve();
    try {
      await landing`BEGIN`;
      await landing`SELECT pg_advisory_xact_lock(hashtext('crowd'))`;
      const busy = await sweepRecords(maintenance, {
        ...write,
        now: LATER,
        maxAgeSec: 3600,
        historyDays: 90,
      });
      expect(busy).toMatchObject({ reporters: 0 });
      expect(busy.busy).toBeGreaterThanOrEqual(1);
      expect(await keys()).toEqual(["stale"]);
    } finally {
      await landing`ROLLBACK`;
      landing.release();
      await maintenance.end();
    }
    expect(await sweep(LATER)).toMatchObject({ reporters: 1 });
  });
});
