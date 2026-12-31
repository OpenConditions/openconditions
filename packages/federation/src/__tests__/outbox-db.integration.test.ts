import { REVISIONED_CLASSES } from "@openconditions/core/server";
import {
  journalSourceLiveness,
  openSourcePublication,
  pruneOutbox,
  publishSources,
  reconcileFederation,
  type SelectionFacts,
  SOURCE_LIVENESS_INTERVAL_SEC,
  type SourcePublication,
  seedFederation,
  syncSources as syncCatalogue,
  syncEventPublication,
  tombstoneRecords,
  writeRecord,
  writeRecordIn,
  writeSnapshot,
} from "@openconditions/storage";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ensureJournalEpoch } from "../journal.js";
import {
  decodeOutboxCursor,
  encodeOutboxCursor,
  entryBytes,
  OUTBOX_CURSOR_START,
  OUTBOX_DEFAULT_LIMIT,
  OUTBOX_PAGE_MAX_ENTRY_BYTES,
  type OutboxCursor,
  type OutboxPage,
  type OutboxRead,
  outboxEtag,
  readOutbox,
  wirePage,
} from "../outbox.js";
import type { OutboxEntry, RecordOutboxEntry } from "../record-filter.js";
import {
  crowdReportDraft,
  featureDraft,
  featureId,
  incidentDraft,
  journalFrontier,
  journalSize,
  laneRestriction,
  offerDraft,
  offerId,
  peerSituation,
  REPORTER_KEY,
  roadworksDraft,
  setEvidence,
  situationId,
  speedReading,
  startDatabase,
  subscribe,
  WRITTEN_AT,
  writeCtx,
  writeOwn,
} from "./record-fixtures.integration.js";

let db: Awaited<ReturnType<typeof startDatabase>>;
let sql: postgres.Sql;

const LATER = "2026-10-01T10:05:05.000Z";
const NOW = "2026-10-01T10:10:00.000Z";

// Each test starts with a truncated journal. Polls after writes query its actual frontier.
const base = OUTBOX_CURSOR_START;

/** The catalogue as given, a source it opens again having been reviewed for that. */
const syncSources = (client: postgres.Sql, sources: Parameters<typeof syncCatalogue>[1]) =>
  syncCatalogue(client, sources, { restore: true });

function source(
  id: string,
  product: "events" | "flow",
  options: { restricted?: boolean; accessMode?: "on_demand"; extrasFederate?: boolean } = {},
) {
  return {
    id,
    domain: "roads",
    format: "datex2",
    product,
    tier: "authoritative",
    country: "NL",
    operator: "Test",
    license: "CC0-1.0",
    attribution: "Test",
    restricted: options.restricted ?? false,
    ...(options.accessMode ? { accessMode: options.accessMode } : {}),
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

interface JournalRow {
  seq: string;
  operation: string;
  record_class: string | null;
  record_id: string;
  canonical_id: string | null;
  kind: string;
  domain: string;
  before: SelectionFacts | null;
  after: SelectionFacts | null;
  snapshot: Record<string, unknown> | null;
  tombstone_reason: string | null;
}

async function journalFor(recordId: string): Promise<JournalRow[]> {
  return sql<JournalRow[]>`
    SELECT seq::text AS seq, operation, record_class, record_id, canonical_id, kind, domain,
           before, after, snapshot, tombstone_reason
    FROM conditions.federation_outbox o
    WHERE record_id = ${recordId}
    ORDER BY o.seq ASC`;
}

const cursorOf = (entry: OutboxEntry) => encodeOutboxCursor({ txid: entry.txid, seq: entry.seq });

/** What each entry is about: a record's id, or the source of a liveness entry. */
const ids = (entries: readonly OutboxEntry[]) =>
  entries.map((e) => (e.operation === "liveness" ? e.sourceId : e.recordId));

/** A page's record entries. */
const records = (page: OutboxPage) =>
  page.orderedItems.filter((e): e is RecordOutboxEntry => e.operation !== "liveness");

/** A tombstone of stored records, in its own transaction, as the sweep or an erasure writes it. */
async function tombstone(cls: "situation" | "feature" | "offer", id: string, reason: string) {
  const sourceId = id.split(":")[2]!;
  await publishSources(sql, [sourceId], (publication) =>
    tombstoneRecords(publication, sourceId, cls, [id], reason, writeCtx(LATER)),
  );
}

beforeAll(async () => {
  db = await startDatabase();
  sql = db.sql;
}, 120_000);

afterAll(async () => {
  await db?.close();
}, 30_000);

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.federation_outbox,
    conditions.source_publication CASCADE`;
  await sql`DELETE FROM conditions.federation_subscription`;
});

describe("capture in the writing transaction", () => {
  it("a rolled-back write appends nothing", async () => {
    await expect(
      sql.begin(async (tx) => {
        const publication = await openSourcePublication(tx, ["nl-ndw-events"]);
        await writeRecordIn(publication, { draft: incidentDraft("rollback") }, writeCtx());
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await journalFor(situationId("rollback"))).toEqual([]);
    expect(await sql`SELECT id FROM conditions.situation`).toHaveLength(0);
  });

  it("journals a situation's create, update and tombstone with its class, id, kind and domain", async () => {
    const id = situationId("lifecycle");
    await writeOwn(sql, incidentDraft("lifecycle"));
    await writeOwn(
      sql,
      incidentDraft("lifecycle", { severity: { label: "minor", source: "declared" } }),
      LATER,
    );
    await tombstone("situation", id, "withdrawn");

    const entries = await journalFor(id);
    expect(entries.map((e) => e.operation)).toEqual(["create", "update", "delete"]);
    const [stored] = await sql<{ canonical_id: string; domain: string }[]>`
      SELECT canonical_id, domain FROM conditions.situation WHERE id = ${id}`;
    for (const entry of entries) {
      expect(entry).toMatchObject({
        record_class: "situation",
        record_id: id,
        canonical_id: stored!.canonical_id,
        kind: "incident",
        domain: stored!.domain,
      });
    }
    expect(entries.map((e) => e.snapshot?.["revision"])).toEqual([1, 2, undefined]);
    expect(entries[1]!.snapshot!["severity"]).toMatchObject({ label: "minor" });
    expect(entries[2]).toMatchObject({ snapshot: null, tombstone_reason: "withdrawn" });
    const seqs = entries.map((e) => Number(e.seq));
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
  });

  it("journals a feature's and an offer's changes the same way", async () => {
    await writeOwn(sql, featureDraft("f1", 2));
    await writeOwn(sql, featureDraft("f1", 3), LATER);
    await tombstone("feature", featureId("f1"), "withdrawn");
    await writeOwn(sql, offerDraft("o1"));
    await writeOwn(sql, offerDraft("o1", "25.00"), LATER);
    await tombstone("offer", offerId("o1"), "superseded");

    const features = await journalFor(featureId("f1"));
    expect(features.map((e) => [e.operation, e.record_class, e.kind])).toEqual([
      ["create", "feature", "measurement_site"],
      ["update", "feature", "measurement_site"],
      ["delete", "feature", "measurement_site"],
    ]);
    expect(features[2]).toMatchObject({ snapshot: null, tombstone_reason: "withdrawn" });
    const offers = await journalFor(offerId("o1"));
    expect(offers.map((e) => [e.operation, e.record_class, e.kind])).toEqual([
      ["create", "offer", "parking_rate"],
      ["update", "offer", "parking_rate"],
      ["delete", "offer", "parking_rate"],
    ]);
    expect(offers[1]!.snapshot!["maxPrice"]).toMatchObject({ amount: "25.00" });
    expect(offers[2]).toMatchObject({ snapshot: null, tombstone_reason: "superseded" });
    expect([...features, ...offers].some((e) => e.before?.priority || e.after?.priority)).toBe(
      false,
    );
  });

  it("journals a restored record as a create", async () => {
    await writeOwn(sql, incidentDraft("restored"));
    await tombstone("situation", situationId("restored"), "withdrawn");
    await writeOwn(sql, incidentDraft("restored"), NOW);
    expect((await journalFor(situationId("restored"))).map((e) => e.operation)).toEqual([
      "create",
      "delete",
      "create",
    ]);
  });

  it("journals nothing for an unchanged write, nor for a feed poll that only slides an expiry", async () => {
    const id = situationId("steady");
    const poll = (expiresAt: string) =>
      writeSnapshot(
        sql,
        "nl-ndw-events",
        {
          situations: [
            incidentDraft("steady", {
              freshness: { fetchedAt: WRITTEN_AT, expiresAt },
            }),
          ],
        },
        { ...writeCtx(), complete: false },
      );
    await poll("2026-10-01T11:00:00.000Z");
    await writeOwn(
      sql,
      incidentDraft("steady", {
        freshness: { fetchedAt: WRITTEN_AT, expiresAt: "2026-10-01T11:00:00.000Z" },
      }),
      LATER,
    );
    await poll("2026-10-01T12:00:00.000Z");

    const [row] = await sql<{ revision: number; expires_at: Date }[]>`
      SELECT revision, expires_at FROM conditions.situation WHERE id = ${id}`;
    expect(row).toEqual({ revision: 1, expires_at: new Date("2026-10-01T12:00:00.000Z") });
    expect((await journalFor(id)).map((e) => e.operation)).toEqual(["create"]);
  });

  it("journals a crowd report's evidence and lifetime, but never a moderation flag", async () => {
    const draft = crowdReportDraft("evidence");
    const { id } = await writeOwn(sql, draft);
    // Nobody can be told of a report before its evidence is weighed.
    expect(await journalFor(id)).toEqual([]);
    await setEvidence(sql, id, "self_reported", 0);
    await setEvidence(sql, id, "corroborated", 1);
    await sql`UPDATE conditions.situation SET flagged_at = ${NOW} WHERE id = ${id}`;
    await setEvidence(sql, id, "corroborated", 1, "2026-10-01T10:40:05.000Z");

    const entries = await journalFor(id);
    expect(entries.map((e) => e.operation)).toEqual(["create", "update", "update"]);
    expect(entries.map((e) => e.snapshot!["revision"])).toEqual([1, 1, 1]);
    expect(entries.map((e) => [e.before?.evidence, e.after?.evidence])).toEqual([
      [undefined, "self_reported"],
      ["self_reported", "corroborated"],
      ["corroborated", "corroborated"],
    ]);
    expect(entries[0]!.snapshot!["evidence"]).toEqual({
      state: "self_reported",
      confidenceScore: 0.2,
      routingEligible: false,
      corroborations: 0,
    });
    expect(entries[1]!.snapshot!["evidence"]).toEqual({
      state: "corroborated",
      confidenceScore: 0.4,
      routingEligible: true,
      corroborations: 1,
    });
    expect(entries[2]!.snapshot!["evidence"]).toEqual(entries[1]!.snapshot!["evidence"]);
    expect(JSON.stringify(entries)).not.toContain("flagged");
    // Who reported it stays here, so a deleted reporter leaves nothing to clean up in the journal.
    expect(JSON.stringify(entries)).not.toContain(REPORTER_KEY);
  });

  it("never journals a peer's record, its update or its tombstone", async () => {
    const ctx = writeCtx();
    expect((await writeRecord(sql, { stored: peerSituation("p1", 1) }, ctx)).status).toBe(
      "created",
    );
    expect((await writeRecord(sql, { stored: peerSituation("p1", 2) }, ctx)).status).toBe(
      "updated",
    );
    const tombstoned = { ...peerSituation("p1", 3), tombstone: { reason: "cancelled", at: LATER } };
    expect((await writeRecord(sql, { stored: tombstoned }, ctx)).status).toBe("updated");
    const [row] = await sql`SELECT instance_id, tombstone_reason FROM conditions.situation`;
    expect(row).toEqual({ instance_id: "peer.example.net", tombstone_reason: "cancelled" });
    expect(await journalSize(sql)).toBe(0);
  });

  it("never journals an on-demand answer", async () => {
    const draft = incidentDraft("on-demand");
    await writeOwn(sql, {
      ...draft,
      provenance: { ...(draft["provenance"] as object), accessMode: "on_demand" },
      freshness: { fetchedAt: WRITTEN_AT, expiresAt: "2026-10-01T10:15:00.000Z" },
    });
    expect(await journalSize(sql)).toBe(0);
  });

  it("an erasure removes the record's earlier entries and keeps the deletes", async () => {
    const id = situationId("erased");
    await writeOwn(sql, incidentDraft("erased"));
    await writeOwn(sql, incidentDraft("bystander"));
    await writeOwn(
      sql,
      incidentDraft("erased", { headline: [{ lang: "nl", text: "Ongeval, Jan de Vries" }] }),
      LATER,
    );
    await tombstone("situation", id, "withdrawn");
    await tombstone("situation", id, "rights_revoked");

    const entries = await journalFor(id);
    expect(entries.map((e) => [e.operation, e.tombstone_reason, e.snapshot])).toEqual([
      ["delete", "withdrawn", null],
      ["delete", "rights_revoked", null],
    ]);
    expect(JSON.stringify(entries)).not.toContain("Jan de Vries");
    expect((await journalFor(situationId("bystander"))).map((e) => e.operation)).toEqual([
      "create",
    ]);
  });

  it("marks priority for a closure, all lanes closed, or an incident", async () => {
    await writeOwn(sql, incidentDraft("incident-no-effects", { effects: [] }));
    await writeOwn(
      sql,
      roadworksDraft("works-closure", {
        effects: [(incidentDraft("works-closure")["effects"] as unknown[])[0]],
      }),
    );
    await writeOwn(
      sql,
      roadworksDraft("works-all-lanes", {
        effects: [laneRestriction("works-all-lanes/now", "all_lanes_closed")],
      }),
    );
    await writeOwn(
      sql,
      roadworksDraft("works-some-lanes", {
        effects: [laneRestriction("works-some-lanes/now", "some_lanes_closed")],
      }),
    );
    await writeOwn(sql, roadworksDraft("works-phased"));

    const priority = async (local: string) =>
      (await journalFor(situationId(local)))[0]!.after!.priority;
    expect(await priority("incident-no-effects")).toBe(true);
    expect(await priority("works-closure")).toBe(true);
    expect(await priority("works-all-lanes")).toBe(true);
    expect(await priority("works-some-lanes")).toBe(false);
    expect(await priority("works-phased")).toBe(false);
  });
});

describe("readOutbox maps journal rows to record entries", () => {
  it("serves a change with its record and a delete with its reason and no record", async () => {
    const id = situationId("wire");
    await writeOwn(sql, incidentDraft("wire", { lon: 5.3 }));
    await tombstone("situation", id, "withdrawn");

    const page = await readOutbox(sql, { after: base, now: NOW });
    const [change, del] = records(page);
    const [stored] = await sql<{ canonical_id: string; domain: string }[]>`
      SELECT canonical_id, domain FROM conditions.situation WHERE id = ${id}`;
    expect(change).toMatchObject({
      operation: "create",
      recordClass: "situation",
      recordId: id,
      canonicalId: stored!.canonical_id,
      kind: "incident",
      domain: stored!.domain,
    });
    expect(change).not.toHaveProperty("property");
    expect(change!.record).toMatchObject({
      id,
      class: "situation",
      revision: 1,
      location: { geometry: { type: "Point", coordinates: [5.3, 52.37] } },
      provenance: { instanceId: "test.local", sourceId: "nl-ndw-events" },
    });
    expect(Date.parse(change!.createdAt)).not.toBeNaN();
    expect(del).toMatchObject({
      operation: "delete",
      recordId: id,
      tombstone: true,
      reason: "withdrawn",
      revision: 2,
    });
    expect(del).not.toHaveProperty("record");
  });

  it("strips the reporter and passes crowd reports only once corroborated, unless asked", async () => {
    const { id } = await writeOwn(sql, crowdReportDraft("read"));
    const [stored] = await sql<{ record: { provenance: Record<string, unknown> } }[]>`
      SELECT record FROM conditions.situation WHERE id = ${id}`;
    expect(JSON.stringify(stored!.record)).toContain(REPORTER_KEY);
    await setEvidence(sql, id, "self_reported", 0);
    await setEvidence(sql, id, "corroborated", 1);

    const byDefault = await readOutbox(sql, { after: base, now: NOW });
    expect(records(byDefault).map((e) => e.record?.evidence?.state)).toEqual(["corroborated"]);
    const asked = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { minEvidenceTier: "self_reported" },
    });
    expect(records(asked).map((e) => e.record?.evidence?.state)).toEqual([
      "self_reported",
      "corroborated",
    ]);
    expect(JSON.stringify([byDefault, asked])).not.toContain(REPORTER_KEY);
    for (const entry of records(asked)) {
      expect(entry.record!.provenance).not.toHaveProperty("reporter");
    }
    expect(byDefault.highWaterMark).toBe(asked.highWaterMark);
  });

  it("carries a record's extras only from a source that federates them", async () => {
    await syncSources(sql, [
      source("nl-ndw-events", "events", { extrasFederate: false }),
      source("nl-rws", "events", { extrasFederate: true }),
    ]);
    const extras = { extras: { situationRecordExtension: "x" } };
    await writeOwn(sql, incidentDraft("kept-home", extras));
    await writeOwn(sql, incidentDraft("shared", { ...extras, sourceId: "nl-rws" }));

    const page = await readOutbox(sql, { after: base, now: NOW });
    const byId = new Map(records(page).map((e) => [e.recordId, e.record]));
    expect(byId.get(situationId("kept-home"))).not.toHaveProperty("extras");
    expect(byId.get(situationId("shared", "nl-rws"))!.extras).toEqual({
      situationRecordExtension: "x",
    });
  });

  it("withholds a restricted source's changes journalled before it turned restricted, but not their deletes", async () => {
    const sync = (restricted: boolean) =>
      syncSources(sql, [
        source("nl-ndw-events", "events", { restricted }),
        source("nl-ndw-flow", "flow", { restricted }),
        source("nl-rws", "events"),
      ]);
    await sync(false);
    await writeOwn(sql, incidentDraft("turned-restricted"));
    await writeOwn(sql, incidentDraft("ended-before"));
    await writeOwn(sql, incidentDraft("public", { sourceId: "nl-rws" }));
    await tombstone("situation", situationId("ended-before"), "cancelled");
    try {
      await sync(true);
      const page = await readOutbox(sql, { after: base, now: NOW });
      expect(records(page).map((e) => [e.operation, e.recordId])).toEqual([
        ["create", situationId("public", "nl-rws")],
        ["delete", situationId("ended-before")],
      ]);
      // The cursor still passes every withheld entry. It may run past the
      // newest entry, as other transactions in the container move the fence.
      const entries = await sql<{ txid: string; seq: string }[]>`
        SELECT txid::text AS txid, seq::text AS seq FROM conditions.federation_outbox`;
      const mark = decodeOutboxCursor(page.highWaterMark)!;
      const passed = (e: { txid: string; seq: string }) =>
        BigInt(e.txid) < BigInt(mark.txid) ||
        (BigInt(e.txid) === BigInt(mark.txid) && Number(e.seq) <= mark.seq);
      expect(entries.length).toBeGreaterThan(page.orderedItems.length);
      expect(entries.filter((e) => !passed(e))).toEqual([]);
    } finally {
      await sync(false);
    }
  });

  it("serves nothing of a record erased while its source was restricted, once the source turns public", async () => {
    const sync = (restricted: boolean) =>
      syncSources(sql, [source("nl-ndw-events", "events", { restricted })]);
    await sync(false);
    const id = situationId("erased-restricted");
    await writeOwn(
      sql,
      incidentDraft("erased-restricted", {
        headline: [{ lang: "nl", text: "Ongeval, Jan de Vries" }],
      }),
    );
    try {
      await sync(true);
      await reconcileFederation(sql);
      await tombstone("situation", id, "rights_revoked");
      await sync(false);
      await reconcileFederation(sql);

      const page = await readOutbox(sql, { now: NOW });
      const served = records(page).filter((e) => e.recordId === id);
      expect(served.map((e) => [e.operation, e.reason])).toEqual([
        ["delete", "withdrawn"],
        ["delete", "rights_revoked"],
      ]);
      expect(JSON.stringify(page)).not.toContain("Jan de Vries");
      expect(JSON.stringify(await journalFor(id))).not.toContain("Jan de Vries");
    } finally {
      await sync(false);
    }
  });

  it("applies the subscriber's filter on class, kind and domain", async () => {
    await writeOwn(sql, incidentDraft("filter-incident"));
    await writeOwn(sql, roadworksDraft("filter-works"));
    await writeOwn(sql, featureDraft("filter-site"));

    const kinds = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { kinds: ["roadworks"] },
    });
    expect(ids(kinds.orderedItems)).toEqual([situationId("filter-works")]);
    const classes = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { classes: ["feature"] },
    });
    expect(ids(classes.orderedItems)).toEqual([featureId("filter-site")]);
    const domains = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { domains: ["not-a-domain"] },
    });
    expect(domains.orderedItems).toEqual([]);
    expect(domains.highWaterMark).toBe(kinds.highWaterMark);
  });
});

describe("readOutbox: the composite (txid, seq) cursor page", () => {
  it("resumes within a large transaction without reading the prefix again", async () => {
    const offset = Number.MAX_SAFE_INTEGER - 5000;
    await sql`
      INSERT INTO conditions.federation_outbox
        (seq, source_id, version, ordinal, operation, record_class, record_id, kind, domain,
         revision, tombstone_reason)
      SELECT ${offset}::bigint + n, 'nl-ndw-events', 1, n, 'delete', 'situation', 'row-' || n,
             'incident', 'roads', 1, 'withdrawn'
      FROM generate_series(1, 5000) n`;
    await sql`ANALYZE conditions.federation_outbox`;
    const { txid } = await journalFrontier(sql);

    // Count only this reader's heap visits, independent of timing and plan shape.
    const reader = await sql.reserve();
    try {
      await reader`BEGIN`;
      const visits = async () => {
        const [stats] = await reader<{ fetched: number }[]>`
          SELECT (seq_tup_read + idx_tup_fetch)::int AS fetched
          FROM pg_stat_xact_user_tables
          WHERE relid = 'conditions.federation_outbox'::regclass`;
        return stats!.fetched;
      };
      const before = await visits();
      const page = await readOutbox(reader, {
        after: `${txid}.${offset + 4000}`,
        limit: 2,
        now: NOW,
      });
      expect(ids(page.orderedItems)).toEqual(["row-4001", "row-4002"]);
      expect(page.highWaterMark).toBe(`${txid}.${offset + 4002}`);
      expect((await visits()) - before).toBe(2);
    } finally {
      await reader`ROLLBACK`;
      reader.release();
    }
  });

  it("applies the time floor and priority restriction before limiting a resumed page", async () => {
    await publishSources(sql, ["nl-ndw-events"], async (publication) => {
      for (const draft of [
        incidentDraft("cursor"),
        incidentDraft("old"),
        roadworksDraft("ordinary"),
        incidentDraft("at-floor"),
      ]) {
        await writeRecordIn(publication, { draft }, writeCtx());
      }
    });
    await sql`
      UPDATE conditions.federation_outbox SET created_at =
        CASE WHEN record_id = ${situationId("old")} THEN ${WRITTEN_AT}::timestamptz
             ELSE ${LATER}::timestamptz END`;
    const after = await entryCursor(sql, "cursor");
    const query = { priorityOnly: true, minCreatedAt: LATER, limit: 1, now: NOW };
    const page = await readOutbox(sql, { after, ...query });
    expect(ids(page.orderedItems)).toEqual([situationId("at-floor")]);
    expect(page.highWaterMark).toBe(encodeOutboxCursor(await entryCursor(sql, "at-floor")));
    expect(page.priorityRestricted).toBe(true);
  });

  it("returns entries after the cursor in order, respecting the limit", async () => {
    await writeOwn(sql, incidentDraft("page-a"));
    await writeOwn(sql, incidentDraft("page-b"));
    await writeOwn(sql, incidentDraft("page-c"));

    const page = await readOutbox(sql, { after: base, limit: 2, now: NOW });
    expect(page.type).toBe("OrderedCollectionPage");
    expect(ids(page.orderedItems)).toEqual([situationId("page-a"), situationId("page-b")]);
    expect(page.highWaterMark).toBe(cursorOf(page.orderedItems[1]!));
    expect(page.next).toBe(`/peer/outbox?after=${page.highWaterMark}`);

    const rest = await readOutbox(sql, { after: page.highWaterMark, limit: 100, now: NOW });
    expect(ids(rest.orderedItems)).toEqual([situationId("page-c")]);
    expect(rest.next).toBeUndefined();
  });

  it("accepts the wire-encoded highWaterMark string as the next `after`", async () => {
    await writeOwn(sql, incidentDraft("chain-a"));
    await writeOwn(sql, incidentDraft("chain-b"));

    const first = await readOutbox(sql, { after: base, limit: 1, now: NOW });
    expect(ids(first.orderedItems)).toEqual([situationId("chain-a")]);
    const second = await readOutbox(sql, { after: first.highWaterMark, limit: 1, now: NOW });
    expect(ids(second.orderedItems)).toEqual([situationId("chain-b")]);
  });

  it("is idempotent on retry: re-fetching the same cursor returns the same entries", async () => {
    await writeOwn(sql, incidentDraft("retry-a"));
    await writeOwn(sql, incidentDraft("retry-b"));

    const first = await readOutbox(sql, { after: base, now: NOW });
    const second = await readOutbox(sql, { after: base, now: NOW });
    expect(second.orderedItems).toEqual(first.orderedItems);
    expect(second.highWaterMark).toBe(first.highWaterMark);
  });

  it("advances the highWaterMark even when the filter drops every scanned entry", async () => {
    await writeOwn(sql, incidentDraft("filtered-a", { lon: 5.1 }));
    await writeOwn(sql, incidentDraft("filtered-b", { lon: 5.2 }));

    const page = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { bbox: [100, 0, 101, 1] },
    });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).not.toBe(encodeOutboxCursor(base));
    expect(page.highWaterMark).toBe(encodeOutboxCursor(await journalFrontier(sql)));
  });

  it("filters at source: an out-of-bbox entry leaves a seq gap", async () => {
    await writeOwn(sql, incidentDraft("bbox-in", { lon: 5.1 }));
    await writeOwn(sql, incidentDraft("bbox-out", { lon: 100.5 }));
    await writeOwn(sql, incidentDraft("bbox-in-2", { lon: 5.2 }));

    const page = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { bbox: [5.0, 52.0, 5.5, 52.5] },
    });
    expect(ids(page.orderedItems)).toEqual([situationId("bbox-in"), situationId("bbox-in-2")]);
    const seqs = page.orderedItems.map((e) => e.seq);
    expect(seqs[1]! - seqs[0]!).toBe(2);
    expect(page.highWaterMark).toBe(cursorOf(page.orderedItems[1]!));
  });

  it("leaves an untouched cursor when there is nothing new", async () => {
    const page = await readOutbox(sql, { after: base, now: NOW });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).toBe(encodeOutboxCursor(base));
    expect(page.next).toBeUndefined();
  });

  it("restricts the scan to priority entries and deletes under priorityOnly", async () => {
    await writeOwn(sql, roadworksDraft("pri-works"));
    await writeOwn(sql, incidentDraft("pri-incident"));
    await tombstone("situation", situationId("pri-works"), "withdrawn");

    const page = await readOutbox(sql, { after: base, now: NOW, priorityOnly: true });
    expect(records(page).map((e) => [e.recordId, e.operation])).toEqual([
      [situationId("pri-incident"), "create"],
      [situationId("pri-works"), "delete"],
    ]);
    expect(page.priorityRestricted).toBe(true);
  });
});

describe("readOutbox: the page's byte budget", () => {
  /** An incident whose headline makes its entry about `bytes` long. */
  const sized = (local: string, bytes: number, over: Record<string, unknown> = {}) =>
    incidentDraft(local, { headline: [{ lang: "nl", text: "x".repeat(bytes) }], ...over });

  /** Every page from `after` to the tail, each read at the largest limit. */
  async function pagesFrom(
    after: OutboxCursor,
    filter?: { bbox: [number, number, number, number] },
  ) {
    const pages: OutboxRead[] = [];
    let cursor = encodeOutboxCursor(after);
    for (;;) {
      const page = await readOutbox(sql, {
        after: cursor,
        limit: 500,
        now: NOW,
        ...(filter ? { filter } : {}),
      });
      pages.push(page);
      if (page.next === undefined) return pages;
      expect(page.highWaterMark).not.toBe(cursor);
      cursor = page.highWaterMark;
    }
  }

  const pageBytes = (page: OutboxPage) =>
    page.orderedItems.reduce((sum, e) => sum + entryBytes(e), 0);

  it("splits a run past the budget into pages within it, without a gap or a repeat", async () => {
    const names = Array.from({ length: 7 }, (_, i) => `sized-${i}`);
    for (const name of names) await writeOwn(sql, sized(name, 200_000));

    const pages = await pagesFrom(base);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(pageBytes(page)).toBeLessThanOrEqual(OUTBOX_PAGE_MAX_ENTRY_BYTES);
      expect(page.withheld).toEqual([]);
    }
    expect(pages.flatMap((p) => ids(p.orderedItems))).toEqual(names.map((n) => situationId(n)));
    // Each page ends on its own last entry: the next one starts right after it.
    for (const page of pages) {
      expect(page.highWaterMark).toBe(cursorOf(page.orderedItems.at(-1)!));
    }
  });

  it("withholds an entry larger than a page and serves the entries after it", async () => {
    await writeOwn(sql, incidentDraft("around-a"));
    await writeOwn(sql, sized("too-large", OUTBOX_PAGE_MAX_ENTRY_BYTES));
    await writeOwn(sql, incidentDraft("around-b"));

    const page = await readOutbox(sql, { after: base, limit: 500, now: NOW });
    expect(ids(page.orderedItems)).toEqual([situationId("around-a"), situationId("around-b")]);
    expect(page.withheld).toEqual([
      {
        recordClass: "situation",
        recordId: situationId("too-large"),
        bytes: expect.any(Number) as number,
      },
    ]);
    expect(page.withheld[0]!.bytes).toBeGreaterThan(OUTBOX_PAGE_MAX_ENTRY_BYTES);
    expect(page.next).toBeUndefined();
    expect(page.highWaterMark).toBe(encodeOutboxCursor(await journalFrontier(sql)));
    expect(JSON.stringify(wirePage(page))).not.toContain("withheld");
  });

  it("moves the frontier over a filtered row before the cut, never over one after it", async () => {
    const inside = { lon: 5.1 };
    const outside = { lon: 100.5 };
    await writeOwn(sql, sized("cut-a", 300_000, inside));
    await writeOwn(sql, sized("cut-b", 300_000, inside));
    await writeOwn(sql, incidentDraft("cut-dropped-before", outside));
    await writeOwn(sql, sized("cut-c", 400_000, inside));
    await writeOwn(sql, incidentDraft("cut-dropped-after", outside));
    const filter = { bbox: [5.0, 52.0, 5.5, 52.5] as [number, number, number, number] };

    const [first, second, ...rest] = await pagesFrom(base, filter);
    expect(rest).toEqual([]);
    expect(ids(first!.orderedItems)).toEqual([situationId("cut-a"), situationId("cut-b")]);
    expect(first!.highWaterMark).toBe(
      encodeOutboxCursor(await entryCursor(sql, "cut-dropped-before")),
    );
    expect(first!.next).toBeDefined();
    expect(ids(second!.orderedItems)).toEqual([situationId("cut-c")]);
    expect(second!.highWaterMark).toBe(
      encodeOutboxCursor(await entryCursor(sql, "cut-dropped-after")),
    );
  });
});

describe("readOutbox: the journal's epoch", () => {
  const storedEpoch = async () =>
    (
      await sql<{ epoch: string }[]>`SELECT epoch::text AS epoch FROM conditions.federation_journal`
    )[0]!.epoch;

  it("states the epoch on every page", async () => {
    await writeOwn(sql, incidentDraft("epoch-page"));
    const page = await readOutbox(sql, { now: NOW });
    expect(page.epoch).toBe(await storedEpoch());
    expect(page.cursorAhead).toBeUndefined();
  });

  it("says a cursor this journal has not reached is ahead, with no entries", async () => {
    await writeOwn(sql, incidentDraft("epoch-ahead"));
    const page = await readOutbox(sql, { after: "900000000000.3", now: NOW, limit: 1 });
    expect(page.cursorAhead).toBe(true);
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).toBe("900000000000.3");
    expect(page.next).toBeUndefined();
    expect(page.epoch).toBe(await storedEpoch());
  });

  it("never says the start cursor is ahead, nor one it handed out", async () => {
    expect((await readOutbox(sql, { now: NOW })).cursorAhead).toBeUndefined();
    expect((await readOutbox(sql, { after: "0.0", now: NOW })).cursorAhead).toBeUndefined();
    await writeOwn(sql, incidentDraft("epoch-handed-out"));
    const first = await readOutbox(sql, { now: NOW });
    const next = await readOutbox(sql, { after: first.highWaterMark, now: NOW });
    expect(next.cursorAhead).toBeUndefined();
  });

  it("gives an unchanged page of another epoch another ETag", async () => {
    const page = await readOutbox(sql, { now: NOW });
    const etag = (epoch: string) =>
      outboxEtag(page.highWaterMark, epoch, OUTBOX_CURSOR_START, OUTBOX_DEFAULT_LIMIT, undefined);
    await sql`DELETE FROM conditions.federation_journal`;
    const started = await ensureJournalEpoch(sql, { now: NOW });
    expect(started.started).toBe(true);
    const fresh = await readOutbox(sql, { now: NOW });
    expect(fresh.highWaterMark).toBe(page.highWaterMark);
    expect(fresh.epoch).toBe(started.epoch);
    expect(etag(fresh.epoch)).not.toBe(etag(page.epoch));
  });
});

/** Opens the publication of `sourceId` in the transaction a reserved connection has begun. */
const publishOn = (conn: postgres.ISql, sourceId: string) =>
  openSourcePublication(conn as postgres.TransactionSql, [sourceId]);

/** Writes an own incident of `sourceId` inside an open publication. */
async function writeIn(publication: SourcePublication, sourceId: string, local: string) {
  await writeRecordIn(publication, { draft: incidentDraft(local, { sourceId }) }, writeCtx());
}

async function entryCursor(
  conn: postgres.ISql,
  local: string,
  sourceId = "nl-ndw-events",
): Promise<{ txid: string; seq: number }> {
  const [row] = await conn<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox WHERE record_id = ${situationId(local, sourceId)}`;
  return { txid: row!.txid, seq: Number(row!.seq) };
}

describe("readOutbox: the xmin fence (no permanent skip)", () => {
  it("holds the frontier below an in-flight transaction, then delivers with no skip", async () => {
    // A slow transaction takes the LOWER seq (an identity is assigned at INSERT,
    // not COMMIT) and stays open while a fast one commits a HIGHER seq.
    const slow = await sql.reserve();
    let slowSeq: number;
    try {
      await slow`BEGIN`;
      await writeIn(await publishOn(slow, "nl-ndw-events"), "nl-ndw-events", "fence-slow");
      slowSeq = (await entryCursor(slow, "fence-slow")).seq;

      // Another source's: one of the same source would wait for the slow one.
      await writeOwn(sql, incidentDraft("fence-fast", { sourceId: "nl-rws" }));
      const fastSeq = (await entryCursor(sql, "fence-fast", "nl-rws")).seq;
      expect(slowSeq).toBeLessThan(fastSeq);

      // While the slow transaction runs, the fence withholds both: neither txid
      // is below xmin, so the cursor cannot pass the uncommitted slow write.
      const fenced = await readOutbox(sql, { after: base, now: NOW });
      expect(ids(fenced.orderedItems)).not.toContain(situationId("fence-fast", "nl-rws"));
      expect(ids(fenced.orderedItems)).not.toContain(situationId("fence-slow"));
      expect(fenced.highWaterMark).toBe(encodeOutboxCursor(base));

      await slow`COMMIT`;
    } finally {
      slow.release();
    }

    const after = await readOutbox(sql, { after: base, limit: 500, now: NOW });
    expect(ids(after.orderedItems)).toContain(situationId("fence-slow"));
    expect(ids(after.orderedItems)).toContain(situationId("fence-fast", "nl-rws"));
    const slowEntry = records(after).find((e) => e.recordId === situationId("fence-slow"))!;
    expect(slowEntry.seq).toBe(slowSeq);
  });
});

describe("readOutbox: the composite cursor closes the interleaving skip", () => {
  it("takes the numeric maximum of both journal cursor components", async () => {
    await sql`
      INSERT INTO conditions.federation_outbox
        (txid, seq, source_id, version, ordinal, operation, record_class, record_id, kind, domain,
         tombstone_reason, revision)
      VALUES
        ('9'::xid8, 8, 's', 1, 1, 'delete', 'situation', 'a', 'incident', 'roads', 'withdrawn', 1),
        ('10'::xid8, 9, 's', 2, 1, 'delete', 'situation', 'b', 'incident', 'roads', 'withdrawn', 1),
        ('10'::xid8, 10, 's', 2, 2, 'delete', 'situation', 'c', 'incident', 'roads', 'withdrawn', 1)`;
    expect(await journalFrontier(sql)).toEqual({ txid: "10", seq: 10 });
  });

  // R1 (earlier BEGIN, lower txid) holds seqs that interleave ABOVE R2 (later
  // BEGIN, higher txid). A bare seq cursor fenced only by xmin would serve R1's
  // higher seqs, advance past them, and skip R2's lower seq once R2 commits.
  // The (txid, seq) cursor advances in transaction order, so R2 always sorts
  // after it and is delivered on the next poll.
  it("delivers a later-txid, lower-seq transaction after the reader passed the earlier-txid rows", async () => {
    const r1 = await sql.reserve();
    const r2 = await sql.reserve();
    try {
      await r1`BEGIN`;
      const first = await publishOn(r1, "nl-ndw-events");
      await writeIn(first, "nl-ndw-events", "r1-first");
      await r2`BEGIN`;
      await writeIn(await publishOn(r2, "nl-rws"), "nl-rws", "r2-only");
      await writeIn(first, "nl-ndw-events", "r1-second");

      const r1First = await entryCursor(r1, "r1-first");
      const r1Second = await entryCursor(r1, "r1-second");
      const r2Only = await entryCursor(r2, "r2-only", "nl-rws");
      expect(r1First.seq).toBeLessThan(r2Only.seq);
      expect(r2Only.seq).toBeLessThan(r1Second.seq);
      expect(BigInt(r1First.txid)).toBeLessThan(BigInt(r2Only.txid));

      await r1`COMMIT`;
      const afterR1 = await readOutbox(sql, { after: base, limit: 500, now: NOW });
      expect(ids(afterR1.orderedItems)).toEqual([
        situationId("r1-first"),
        situationId("r1-second"),
      ]);
      expect(afterR1.highWaterMark).toBe(encodeOutboxCursor(r1Second));

      await r2`COMMIT`;
      const resumed = await readOutbox(sql, { after: afterR1.highWaterMark, limit: 500, now: NOW });
      expect(ids(resumed.orderedItems)).toEqual([situationId("r2-only", "nl-rws")]);
      expect(resumed.highWaterMark).toBe(encodeOutboxCursor(r2Only));
    } catch (error) {
      await Promise.all([r1`ROLLBACK`, r2`ROLLBACK`]);
      throw error;
    } finally {
      r1.release();
      r2.release();
    }

    const replay = await readOutbox(sql, { after: base, limit: 500, now: NOW });
    expect(ids(replay.orderedItems)).toEqual([
      situationId("r1-first"),
      situationId("r1-second"),
      situationId("r2-only", "nl-rws"),
    ]);
  });
});

describe("source liveness", () => {
  const FLOW = "nl-ndw-flow";
  const LIVE = {
    classes: ["observation" as const],
    properties: ["traffic.speed"],
    sourceLiveness: true,
  };
  const journalled = async (sourceId: string) =>
    sql.begin((tx) => journalSourceLiveness(tx, sourceId)) as Promise<boolean>;

  beforeEach(async () => {
    await syncSources(sql, [
      source(FLOW, "flow"),
      source("nl-restricted-flow", "flow", { restricted: true }),
      source("nl-on-demand", "flow", { accessMode: "on_demand" }),
    ]);
  });

  afterEach(async () => {
    await syncSources(sql, [source(FLOW, "flow")]);
  });

  it("journals a poll of a public bulk source only for a subscription asking for it", async () => {
    expect(await journalled(FLOW)).toBe(false);
    await subscribe(sql, "situations-live", { classes: ["situation"], sourceLiveness: true });
    expect(await journalled(FLOW)).toBe(false);

    await subscribe(sql, "live", LIVE);
    expect(await journalled(FLOW)).toBe(true);
    expect(await journalled("nl-restricted-flow")).toBe(false);
    expect(await journalled("nl-on-demand")).toBe(false);
    expect(await journalled("not-in-the-catalogue")).toBe(false);
    const [row] = await journalFor(FLOW);
    expect(row).toMatchObject({
      operation: "liveness",
      record_class: null,
      record_id: FLOW,
      kind: "liveness",
      domain: "roads",
      tombstone_reason: null,
      snapshot: { sourceId: FLOW, polledAt: expect.any(String) },
    });
  });

  it("journals at most one entry of a source per interval", async () => {
    await subscribe(sql, "live", LIVE);
    expect(await journalled(FLOW)).toBe(true);
    expect(await journalled(FLOW)).toBe(false);
    await sql`
      UPDATE conditions.federation_outbox
         SET created_at = now() - make_interval(secs => ${SOURCE_LIVENESS_INTERVAL_SEC + 1})
       WHERE operation = 'liveness'`;
    expect(await journalled(FLOW)).toBe(true);
    expect((await journalFor(FLOW)).map((r) => r.operation)).toEqual(["liveness", "liveness"]);
  });

  it("serves it after what the poll changed, only to a subscriber asking for it", async () => {
    await subscribe(sql, "live", LIVE);
    const site = featureId("live");
    await publishSources(sql, [FLOW], async (publication) => {
      await writeRecordIn(publication, { draft: featureDraft("live") }, writeCtx());
      await journalSourceLiveness(publication.tx, FLOW);
    });

    const plain = await readOutbox(sql, { after: base, now: NOW });
    expect(ids(plain.orderedItems)).toEqual([site]);
    const asked = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { classes: ["feature", "observation"], sourceLiveness: true },
    });
    expect(ids(asked.orderedItems)).toEqual([site, FLOW]);
    expect(asked.orderedItems[1]).toEqual({
      seq: expect.any(Number),
      txid: asked.orderedItems[0]!.txid,
      operation: "liveness",
      sourceId: FLOW,
      domain: "roads",
      polledAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      // How often this instance polls it, so a peer holds the readings as long.
      cadenceSec: 60,
      createdAt: expect.any(String),
    });
    expect(plain.highWaterMark).toBe(asked.highWaterMark);

    const otherDomain = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { ...LIVE, domains: ["weather"] },
    });
    expect(ids(otherDomain.orderedItems)).toEqual([]);
    const situations = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { classes: ["situation"], sourceLiveness: true },
    });
    expect(ids(situations.orderedItems)).toEqual([]);
  });

  it("withholds the liveness of a source turned restricted", async () => {
    await subscribe(sql, "live", LIVE);
    expect(await journalled(FLOW)).toBe(true);
    await syncSources(sql, [source(FLOW, "flow", { restricted: true })]);
    const page = await readOutbox(sql, { after: base, now: NOW, filter: LIVE });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).not.toBe(encodeOutboxCursor(base));
  });
});

describe("seedFederation", () => {
  it("journals what was stored before its class had events, once", async () => {
    await syncEventPublication(sql, []);
    await writeOwn(sql, incidentDraft("seed-live"));
    await writeOwn(sql, incidentDraft("seed-ended"));
    await tombstone("situation", situationId("seed-ended"), "cancelled");
    await writeOwn(sql, featureDraft("seed-site"));
    await writeOwn(sql, speedReading(70, "2026-10-01T10:00:00Z"));
    await writeRecord(sql, { stored: peerSituation("seed-peer") }, writeCtx());
    expect(await journalSize(sql)).toBe(0);

    await syncEventPublication(sql, REVISIONED_CLASSES);
    expect(await seedFederation(sql, { batchSize: 1 })).toEqual({ journalled: 2, busy: [] });
    for (const id of [situationId("seed-live"), featureId("seed-site")]) {
      expect(
        (await journalFor(id)).map((r) => r.operation),
        id,
      ).toEqual(["create"]);
    }
    expect(await journalFor(situationId("seed-ended"))).toEqual([]);
    expect(await seedFederation(sql)).toEqual({ journalled: 0, busy: [] });
    expect(await journalSize(sql)).toBe(2);
  });
});

describe("readOutbox after the journal was pruned", () => {
  /** Ages the events of the named records past every window. */
  const age = (...locals: string[]) => sql`
    UPDATE conditions.federation_outbox SET created_at = ${NOW}::timestamptz - interval '40 days'
     WHERE record_id = ANY(${locals.map((local) => situationId(local))})`;

  it("reads forward from the start, without the pruned entries", async () => {
    await writeOwn(sql, incidentDraft("old"));
    await writeOwn(sql, incidentDraft("keep-a"));
    await writeOwn(sql, incidentDraft("keep-b"));
    await age("old");
    expect((await pruneOutbox(sql, { now: NOW })).deleted).toBe(1);
    const page = await readOutbox(sql, { after: base, now: NOW });
    expect(ids(page.orderedItems)).toEqual([situationId("keep-a"), situationId("keep-b")]);
  });

  it("goes on for a peer whose cursor had passed the pruned range", async () => {
    await writeOwn(sql, incidentDraft("fwd-a"));
    await writeOwn(sql, incidentDraft("fwd-b"));
    const first = await readOutbox(sql, { after: base, limit: 1, now: NOW });
    expect(ids(first.orderedItems)).toEqual([situationId("fwd-a")]);
    await age("fwd-a");
    expect((await pruneOutbox(sql, { now: NOW })).deleted).toBe(1);
    const second = await readOutbox(sql, { after: first.highWaterMark, now: NOW });
    expect(ids(second.orderedItems)).toEqual([situationId("fwd-b")]);
  });
});
