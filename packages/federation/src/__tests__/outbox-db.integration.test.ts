import { observationId } from "@openconditions/model";
import {
  journalSourceLiveness,
  reconcileFederation,
  SOURCE_LIVENESS_INTERVAL_SEC,
  seedFederation,
  syncSources,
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
  laneRestriction,
  offerDraft,
  offerId,
  peerSituation,
  REPORTER_KEY,
  roadworksDraft,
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

interface JournalRow {
  seq: string;
  operation: string;
  record_class: string;
  record_id: string;
  canonical_id: string | null;
  kind: string;
  domain: string;
  property: string | null;
  priority: boolean;
  snapshot: Record<string, unknown> | null;
  tombstone_reason: string | null;
}

async function journalFor(recordId: string): Promise<JournalRow[]> {
  return sql<JournalRow[]>`
    SELECT seq::text AS seq, operation, record_class, record_id, canonical_id, kind, domain,
           property, priority, snapshot, tombstone_reason
    FROM conditions.federation_outbox o
    WHERE record_id = ${recordId}
    ORDER BY o.seq ASC`;
}

async function journalSize(): Promise<number> {
  const [row] = await sql<{ count: number }[]>`
    SELECT count(*)::int AS count FROM conditions.federation_outbox`;
  return row?.count ?? 0;
}

/** The current maximum committed composite `(txid, seq)` cursor: a baseline
 *  any later (higher-txid) entry sorts strictly after. */
async function frontier(): Promise<OutboxCursor> {
  const [row] = await sql<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox o
    ORDER BY o.txid DESC, o.seq DESC
    LIMIT 1`;
  return row ? { txid: row.txid, seq: Number(row.seq) } : { txid: "0", seq: 0 };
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
  await sql.begin((tx) => tombstoneRecords(tx, cls, [id], reason, writeCtx(LATER)));
}

/** Sets a crowd report's evidence columns, as the evidence recompute does. */
async function setEvidence(id: string, state: string, corroborations: number) {
  await sql`
    UPDATE conditions.situation
    SET evidence_state = ${state}, confidence_score = ${0.2 * (corroborations + 1)},
        routing_eligible = ${state !== "self_reported"}, corroborations = ${corroborations}
    WHERE id = ${id}`;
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
    conditions.observation_latest, conditions.federation_outbox CASCADE`;
  await sql`DELETE FROM conditions.federation_subscription`;
  await subscribe(sql, "all");
});

describe("capture is gated on a subscription that wants the record", () => {
  // Regression: an ungated capture journalled the whole feed churn of an
  // instance with no peers, which nothing read and nothing pruned.
  it("journals nothing while no peer subscribes", async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
    await writeOwn(sql, incidentDraft("nosub"));
    await writeOwn(sql, featureDraft("nosub"));
    await writeOwn(sql, offerDraft("nosub"));
    await tombstone("situation", situationId("nosub"), "withdrawn");
    expect(await journalSize()).toBe(0);
  });

  it("journals nothing of a class no subscription names", async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
    await subscribe(sql, "features", { classes: ["feature"] });
    await writeOwn(sql, incidentDraft("other-class"));
    await writeOwn(sql, offerDraft("other-class"));
    expect(await journalSize()).toBe(0);
    await writeOwn(sql, featureDraft("named-class"));
    expect((await journalFor(featureId("named-class"))).map((e) => e.operation)).toEqual([
      "create",
    ]);
  });

  it("starts journalling once a peer subscribes, without replaying what came before", async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
    await writeOwn(sql, incidentDraft("latesub"));
    await subscribe(sql, "late");
    await writeOwn(
      sql,
      incidentDraft("latesub", { severity: { label: "minor", source: "declared" } }),
      LATER,
    );
    expect((await journalFor(situationId("latesub"))).map((e) => e.operation)).toEqual(["update"]);
  });

  it("journals observations only for a subscription naming their property", async () => {
    await writeOwn(sql, speedReading(80, "2026-10-01T10:00:00Z"));
    await subscribe(sql, "situations-and-speed", {
      classes: ["situation"],
      properties: ["traffic.speed"],
    });
    await writeOwn(sql, speedReading(81, "2026-10-01T10:01:00Z"));
    await subscribe(sql, "flow", { classes: ["observation"], properties: ["traffic.flow"] });
    await writeOwn(sql, speedReading(82, "2026-10-01T10:02:00Z"));
    expect(await journalSize()).toBe(0);

    await subscribe(sql, "speed", { classes: ["observation"], properties: ["traffic.speed"] });
    const reading = speedReading(83, "2026-10-01T10:03:00Z");
    await writeOwn(sql, reading);
    const [entry] = await journalFor(reading["id"] as string);
    expect(entry).toMatchObject({
      operation: "update",
      record_class: "observation",
      kind: "observation",
      property: "traffic.speed",
      priority: false,
    });
    expect(entry!.snapshot).toMatchObject({ id: reading["id"], result: { value: 83 } });
    expect(entry!.domain).toBe(entry!.snapshot!["domain"]);
  });
});

describe("capture in the writing transaction", () => {
  it("a rolled-back write appends nothing", async () => {
    await expect(
      sql.begin(async (tx) => {
        await writeRecordIn(tx, { draft: incidentDraft("rollback") }, writeCtx());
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
        property: null,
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
    expect([...features, ...offers].every((e) => !e.priority)).toBe(true);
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
    await setEvidence(id, "self_reported", 0);
    await setEvidence(id, "corroborated", 1);
    await sql`UPDATE conditions.situation SET flagged_at = ${NOW} WHERE id = ${id}`;
    await sql`UPDATE conditions.situation SET expires_at = expires_at + interval '10 minutes'
      WHERE id = ${id}`;

    const entries = await journalFor(id);
    expect(entries.map((e) => e.operation)).toEqual(["create", "update", "update", "update"]);
    expect(entries.map((e) => e.snapshot!["revision"])).toEqual([1, 1, 1, 1]);
    expect(entries[0]!.snapshot).not.toHaveProperty("evidence");
    expect(entries[1]!.snapshot!["evidence"]).toEqual({
      state: "self_reported",
      confidenceScore: 0.2,
      routingEligible: false,
      corroborations: 0,
    });
    expect(entries[2]!.snapshot!["evidence"]).toEqual({
      state: "corroborated",
      confidenceScore: 0.4,
      routingEligible: true,
      corroborations: 1,
    });
    expect(entries[3]!.snapshot!["evidence"]).toEqual(entries[2]!.snapshot!["evidence"]);
    expect(JSON.stringify(entries)).not.toContain("flagged");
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
    expect(await journalSize()).toBe(0);
  });

  it("never journals an on-demand answer", async () => {
    const draft = incidentDraft("on-demand");
    await writeOwn(sql, {
      ...draft,
      provenance: { ...(draft["provenance"] as object), accessMode: "on_demand" },
      freshness: { fetchedAt: WRITTEN_AT, expiresAt: "2026-10-01T10:15:00.000Z" },
    });
    expect(await journalSize()).toBe(0);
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

    const priority = async (local: string) => (await journalFor(situationId(local)))[0]!.priority;
    expect(await priority("incident-no-effects")).toBe(true);
    expect(await priority("works-closure")).toBe(true);
    expect(await priority("works-all-lanes")).toBe(true);
    expect(await priority("works-some-lanes")).toBe(false);
    expect(await priority("works-phased")).toBe(false);
  });
});

describe("readOutbox maps journal rows to record entries", () => {
  it("serves a change with its record and a delete with its reason and no record", async () => {
    const base = await frontier();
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

  it("serves an observation with its property", async () => {
    await subscribe(sql, "speed", { classes: ["observation"], properties: ["traffic.speed"] });
    const base = await frontier();
    const reading = speedReading(64, "2026-10-01T10:04:00Z");
    await writeOwn(sql, reading);
    const page = await readOutbox(sql, { after: base, now: NOW });
    expect(page.orderedItems).toHaveLength(1);
    expect(page.orderedItems[0]).toMatchObject({
      recordClass: "observation",
      recordId: reading["id"],
      kind: "observation",
      property: "traffic.speed",
      record: { result: { value: 64 } },
    });
  });

  it("strips the reporter and passes crowd reports only once corroborated, unless asked", async () => {
    const base = await frontier();
    const { id } = await writeOwn(sql, crowdReportDraft("read"));
    const [stored] = await sql<{ record: { provenance: Record<string, unknown> } }[]>`
      SELECT record FROM conditions.situation WHERE id = ${id}`;
    expect(JSON.stringify(stored!.record)).toContain(REPORTER_KEY);
    await setEvidence(id, "self_reported", 0);
    await setEvidence(id, "corroborated", 1);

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
    const source = (id: string, extrasFederate: boolean) => ({
      id,
      domain: "roads",
      format: "datex2",
      product: "events",
      tier: "authoritative",
      country: "NL",
      operator: "Test",
      license: "CC0-1.0",
      attribution: "Test",
      restricted: false,
      cadenceSec: 60,
      freshnessWindowSec: 600,
      extrasAllow: ["situationRecordExtension"],
      extrasFederate,
    });
    await syncSources(sql, [source("nl-ndw-events", false), source("nl-rws", true)]);
    const base = await frontier();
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
    const source = (id: string, restricted: boolean) => ({
      id,
      domain: "roads",
      format: "datex2",
      product: id === "nl-ndw-flow" ? "flow" : "events",
      tier: "authoritative",
      country: "NL",
      operator: "Test",
      license: "CC0-1.0",
      attribution: "Test",
      restricted,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    });
    const sync = (restricted: boolean) =>
      syncSources(sql, [
        source("nl-ndw-events", restricted),
        source("nl-ndw-flow", restricted),
        source("nl-rws", false),
      ]);
    await sync(false);
    const base = await frontier();
    await writeOwn(sql, incidentDraft("turned-restricted"));
    await writeOwn(sql, incidentDraft("ended-before"));
    await subscribe(sql, "speed", { classes: ["observation"], properties: ["traffic.speed"] });
    await writeOwn(sql, speedReading(80, "2026-10-01T10:00:00Z"));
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
    const source = (restricted: boolean) => ({
      id: "nl-ndw-events",
      domain: "roads",
      format: "datex2",
      product: "events",
      tier: "authoritative",
      country: "NL",
      operator: "Test",
      license: "CC0-1.0",
      attribution: "Test",
      restricted,
      cadenceSec: 60,
      freshnessWindowSec: 600,
    });
    await syncSources(sql, [source(false)]);
    await sql`UPDATE conditions.source SET federation_restricted = restricted`;
    const id = situationId("erased-restricted");
    await writeOwn(
      sql,
      incidentDraft("erased-restricted", {
        headline: [{ lang: "nl", text: "Ongeval, Jan de Vries" }],
      }),
    );
    try {
      await syncSources(sql, [source(true)]);
      await reconcileFederation(sql);
      await tombstone("situation", id, "rights_revoked");
      await syncSources(sql, [source(false)]);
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
      await syncSources(sql, [source(false)]);
    }
  });

  it("applies the subscriber's filter on class, kind and domain", async () => {
    const base = await frontier();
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
        (seq, operation, record_class, record_id, kind, domain, tombstone_reason)
      SELECT ${offset}::bigint + n, 'delete', 'situation', 'row-' || n, 'incident', 'roads', 'withdrawn'
      FROM generate_series(1, 5000) n`;
    await sql`ANALYZE conditions.federation_outbox`;
    const { txid } = await frontier();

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
    await sql.begin(async (tx) => {
      for (const draft of [
        incidentDraft("cursor"),
        incidentDraft("old"),
        roadworksDraft("ordinary"),
        incidentDraft("at-floor"),
      ]) {
        await writeRecordIn(tx, { draft }, writeCtx());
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
    const base = await frontier();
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
    const base = await frontier();
    await writeOwn(sql, incidentDraft("chain-a"));
    await writeOwn(sql, incidentDraft("chain-b"));

    const first = await readOutbox(sql, { after: base, limit: 1, now: NOW });
    expect(ids(first.orderedItems)).toEqual([situationId("chain-a")]);
    const second = await readOutbox(sql, { after: first.highWaterMark, limit: 1, now: NOW });
    expect(ids(second.orderedItems)).toEqual([situationId("chain-b")]);
  });

  it("is idempotent on retry: re-fetching the same cursor returns the same entries", async () => {
    const base = await frontier();
    await writeOwn(sql, incidentDraft("retry-a"));
    await writeOwn(sql, incidentDraft("retry-b"));

    const first = await readOutbox(sql, { after: base, now: NOW });
    const second = await readOutbox(sql, { after: base, now: NOW });
    expect(second.orderedItems).toEqual(first.orderedItems);
    expect(second.highWaterMark).toBe(first.highWaterMark);
  });

  it("advances the highWaterMark even when the filter drops every scanned entry", async () => {
    const base = await frontier();
    await writeOwn(sql, incidentDraft("filtered-a", { lon: 5.1 }));
    await writeOwn(sql, incidentDraft("filtered-b", { lon: 5.2 }));

    const page = await readOutbox(sql, {
      after: base,
      now: NOW,
      filter: { bbox: [100, 0, 101, 1] },
    });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).not.toBe(encodeOutboxCursor(base));
    expect(page.highWaterMark).toBe(encodeOutboxCursor(await frontier()));
  });

  it("filters at source: an out-of-bbox entry leaves a seq gap", async () => {
    const base = await frontier();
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
    const base = await frontier();
    const page = await readOutbox(sql, { after: base, now: NOW });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).toBe(encodeOutboxCursor(base));
    expect(page.next).toBeUndefined();
  });

  it("restricts the scan to priority entries and deletes under priorityOnly", async () => {
    const base = await frontier();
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
    const base = await frontier();
    const names = Array.from({ length: 7 }, (_, i) => `sized-${i}`);
    for (const name of names) await writeOwn(sql, sized(name, 200_000));

    const pages = await pagesFrom(base);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) {
      expect(pageBytes(page)).toBeLessThanOrEqual(OUTBOX_PAGE_MAX_ENTRY_BYTES);
      expect(page.withheld).toEqual([]);
    }
    expect(pages.flatMap((p) => ids(p.orderedItems))).toEqual(names.map((n) => situationId(n)));
    expect(pages.slice(0, -1).every((p) => p.next !== undefined)).toBe(true);
    expect(pages.at(-1)!.next).toBeUndefined();
    // Each page ends on its own last entry: the next one starts right after it.
    for (const page of pages) {
      expect(page.highWaterMark).toBe(cursorOf(page.orderedItems.at(-1)!));
    }
  });

  it("withholds an entry larger than a page and serves the entries after it", async () => {
    const base = await frontier();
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
    expect(page.highWaterMark).toBe(encodeOutboxCursor(await frontier()));
    expect(JSON.stringify(wirePage(page))).not.toContain("withheld");
  });

  it("moves the frontier over a filtered row before the cut, never over one after it", async () => {
    const base = await frontier();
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

/** Writes an own incident inside an open transaction, on a reserved connection. */
async function writeIn(conn: postgres.ISql, local: string): Promise<void> {
  await writeRecordIn(conn as postgres.TransactionSql, { draft: incidentDraft(local) }, writeCtx());
}

async function entryCursor(
  conn: postgres.ISql,
  local: string,
): Promise<{ txid: string; seq: number }> {
  const [row] = await conn<{ txid: string; seq: string }[]>`
    SELECT txid::text AS txid, seq::text AS seq
    FROM conditions.federation_outbox WHERE record_id = ${situationId(local)}`;
  return { txid: row!.txid, seq: Number(row!.seq) };
}

describe("readOutbox: the xmin fence (no permanent skip)", () => {
  it("holds the frontier below an in-flight transaction, then delivers with no skip", async () => {
    const base = await frontier();

    // A slow transaction takes the LOWER seq (an identity is assigned at INSERT,
    // not COMMIT) and stays open while a fast one commits a HIGHER seq.
    const slow = await sql.reserve();
    let slowSeq: number;
    try {
      await slow`BEGIN`;
      await writeIn(slow, "fence-slow");
      slowSeq = (await entryCursor(slow, "fence-slow")).seq;

      await writeOwn(sql, incidentDraft("fence-fast"));
      const fastSeq = (await entryCursor(sql, "fence-fast")).seq;
      expect(slowSeq).toBeLessThan(fastSeq);

      // While the slow transaction runs, the fence withholds both: neither txid
      // is below xmin, so the cursor cannot pass the uncommitted slow write.
      const fenced = await readOutbox(sql, { after: base, now: NOW });
      expect(ids(fenced.orderedItems)).not.toContain(situationId("fence-fast"));
      expect(ids(fenced.orderedItems)).not.toContain(situationId("fence-slow"));
      expect(fenced.highWaterMark).toBe(encodeOutboxCursor(base));

      await slow`COMMIT`;
    } finally {
      slow.release();
    }

    const after = await readOutbox(sql, { after: base, limit: 500, now: NOW });
    expect(ids(after.orderedItems)).toContain(situationId("fence-slow"));
    expect(ids(after.orderedItems)).toContain(situationId("fence-fast"));
    const slowEntry = records(after).find((e) => e.recordId === situationId("fence-slow"))!;
    expect(slowEntry.seq).toBe(slowSeq);
  });
});

describe("readOutbox: the composite cursor closes the interleaving skip", () => {
  it("takes the numeric maximum of both journal cursor components", async () => {
    await sql`
      INSERT INTO conditions.federation_outbox
        (txid, seq, operation, record_class, record_id, kind, domain, tombstone_reason, revision)
      VALUES
        ('9'::xid8, 8, 'delete', 'situation', 'a', 'incident', 'roads', 'withdrawn', 1),
        ('10'::xid8, 9, 'delete', 'situation', 'b', 'incident', 'roads', 'withdrawn', 1),
        ('10'::xid8, 10, 'delete', 'situation', 'c', 'incident', 'roads', 'withdrawn', 1)`;
    expect(await frontier()).toEqual({ txid: "10", seq: 10 });
  });

  // R1 (earlier BEGIN, lower txid) holds seqs that interleave ABOVE R2 (later
  // BEGIN, higher txid). A bare seq cursor fenced only by xmin would serve R1's
  // higher seqs, advance past them, and skip R2's lower seq once R2 commits.
  // The (txid, seq) cursor advances in transaction order, so R2 always sorts
  // after it and is delivered on the next poll.
  it("delivers a later-txid, lower-seq transaction after the reader passed the earlier-txid rows", async () => {
    const base = await frontier();
    const r1 = await sql.reserve();
    const r2 = await sql.reserve();
    try {
      await r1`BEGIN`;
      await writeIn(r1, "r1-first");
      await r2`BEGIN`;
      await writeIn(r2, "r2-only");
      await writeIn(r1, "r1-second");

      const r1First = await entryCursor(r1, "r1-first");
      const r1Second = await entryCursor(r1, "r1-second");
      const r2Only = await entryCursor(r2, "r2-only");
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
    } finally {
      r1.release();
      r2.release();
    }

    const drained = ids(
      (await readOutbox(sql, { after: base, limit: 500, now: NOW })).orderedItems,
    );
    expect(drained).toContain(situationId("r1-first"));
    expect(drained).toContain(situationId("r1-second"));
    expect(drained).toContain(situationId("r2-only"));
    expect(drained.indexOf(situationId("r1-first"))).toBeLessThan(
      drained.indexOf(situationId("r2-only")),
    );
    expect(drained.indexOf(situationId("r1-second"))).toBeLessThan(
      drained.indexOf(situationId("r2-only")),
    );
  });

  it("does not skip R2 when a reader drains R1 before R2 commits", async () => {
    const base = await frontier();
    const r1 = await sql.reserve();
    const r2 = await sql.reserve();
    try {
      await r1`BEGIN`;
      await writeIn(r1, "skip-r1a");
      await r2`BEGIN`;
      await writeIn(r2, "skip-r2");
      await writeIn(r1, "skip-r1b");

      const lastR1 = await entryCursor(r1, "skip-r1b");
      // The reader advances over R1's rows while R2 is still open: under a bare
      // seq cursor this is where R2's lower seq would be lost.
      await r1`COMMIT`;
      const firstPoll = await readOutbox(sql, { after: base, limit: 500, now: NOW });
      expect(ids(firstPoll.orderedItems)).toEqual([
        situationId("skip-r1a"),
        situationId("skip-r1b"),
      ]);
      expect(firstPoll.highWaterMark).toBe(encodeOutboxCursor(lastR1));

      await r2`COMMIT`;
      const secondPoll = await readOutbox(sql, {
        after: firstPoll.highWaterMark,
        limit: 500,
        now: NOW,
      });
      expect(ids(secondPoll.orderedItems)).toContain(situationId("skip-r2"));
    } finally {
      r1.release();
      r2.release();
    }
  });
});

describe("source liveness", () => {
  const FLOW = "nl-ndw-flow";
  const source = (id: string, over: { restricted?: boolean; accessMode?: "on_demand" } = {}) => ({
    id,
    domain: "roads",
    format: "datex2",
    product: "flow",
    tier: "authoritative",
    country: "NL",
    operator: "Test",
    license: "CC0-1.0",
    attribution: "Test",
    restricted: over.restricted ?? false,
    ...(over.accessMode ? { accessMode: over.accessMode } : {}),
    cadenceSec: 60,
    freshnessWindowSec: 600,
  });
  const LIVE = {
    classes: ["observation" as const],
    properties: ["traffic.speed"],
    sourceLiveness: true,
  };
  const journalled = async (sourceId: string) =>
    sql.begin((tx) => journalSourceLiveness(tx, sourceId)) as Promise<boolean>;

  beforeEach(async () => {
    await syncSources(sql, [
      source(FLOW),
      source("nl-restricted-flow", { restricted: true }),
      source("nl-on-demand", { accessMode: "on_demand" }),
    ]);
  });

  afterEach(async () => {
    await syncSources(sql, [source(FLOW)]);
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
      record_class: "observation",
      record_id: FLOW,
      kind: "liveness",
      domain: "roads",
      property: null,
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

  it("serves it after the poll's readings, only to a subscriber asking for it", async () => {
    await subscribe(sql, "live", LIVE);
    const base = await frontier();
    const reading = speedReading(77, "2026-10-01T10:05:00Z");
    await sql.begin(async (tx) => {
      await writeRecordIn(tx, { draft: reading }, writeCtx());
      await journalSourceLiveness(tx, FLOW);
    });

    const plain = await readOutbox(sql, { after: base, now: NOW });
    expect(ids(plain.orderedItems)).toEqual([reading["id"]]);
    const asked = await readOutbox(sql, { after: base, now: NOW, filter: LIVE });
    expect(ids(asked.orderedItems)).toEqual([reading["id"], FLOW]);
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
    const base = await frontier();
    expect(await journalled(FLOW)).toBe(true);
    await syncSources(sql, [source(FLOW, { restricted: true })]);
    const page = await readOutbox(sql, { after: base, now: NOW, filter: LIVE });
    expect(page.orderedItems).toEqual([]);
    expect(page.highWaterMark).not.toBe(encodeOutboxCursor(base));
  });
});

describe("seedFederation", () => {
  it("journals what was stored before any subscription wanted it, once", async () => {
    await sql`DELETE FROM conditions.federation_subscription`;
    const reading = speedReading(70, "2026-10-01T10:00:00Z");
    await writeOwn(sql, incidentDraft("seed-live"));
    await writeOwn(sql, incidentDraft("seed-ended"));
    await tombstone("situation", situationId("seed-ended"), "cancelled");
    await writeOwn(sql, featureDraft("seed-site"));
    await writeOwn(sql, reading);
    await writeRecord(sql, { stored: peerSituation("seed-peer") }, writeCtx());
    expect(await journalSize()).toBe(0);

    await subscribe(sql, "all");
    await subscribe(sql, "speed", { classes: ["observation"], properties: ["traffic.speed"] });
    expect(await seedFederation(sql, { batchSize: 1 })).toEqual({ journalled: 3, busy: [] });
    for (const id of [situationId("seed-live"), featureId("seed-site"), reading["id"] as string]) {
      expect(
        (await journalFor(id)).map((r) => r.operation),
        id,
      ).toEqual(["create"]);
    }
    expect(await journalFor(situationId("seed-ended"))).toEqual([]);
    expect(await seedFederation(sql)).toEqual({ journalled: 0, busy: [] });
    expect(await journalSize()).toBe(3);
  });
});

describe("a shrink of a source's series", () => {
  /** A site's level of service, a change-only property, as a full status parse states it. */
  const los = (site: string) => {
    const draft: Record<string, unknown> = {
      ...speedReading(0, "2026-10-01T09:00:00Z"),
      property: "traffic.los",
      result: { type: "category", value: "queuing", vocabulary: "los" },
      subject: { kind: "feature", featureId: featureId(site) },
    };
    draft["id"] = observationId("nl-ndw-flow", draft as Parameters<typeof observationId>[1]);
    return draft;
  };
  const pollAt = (sites: string[], minutes: number) =>
    writeSnapshot(
      sql,
      "nl-ndw-flow",
      { observations: sites.map(los) },
      {
        ...writeCtx(new Date(Date.parse(WRITTEN_AT) + minutes * 60_000).toISOString()),
        complete: false,
        statesComplete: true,
      },
    );

  it("reaches subscribers as the ended readings once it is confirmed", async () => {
    await sql`DELETE FROM conditions.source_shrink`;
    await subscribe(sql, "los", { classes: ["observation"], properties: ["traffic.los"] });
    await pollAt(["s1", "s2", "s3"], 0);
    const base = await frontier();
    await pollAt(["s1"], 1);
    await pollAt(["s1"], 5);
    expect((await readOutbox(sql, { after: base, now: NOW })).orderedItems).toEqual([]);

    expect((await pollAt(["s1"], 11)).observations.ended).toBe(2);
    const endedAt = new Date(Date.parse(WRITTEN_AT) + 11 * 60_000).toISOString();
    const page = await readOutbox(sql, { after: base, now: NOW });
    const validUntil = (e: RecordOutboxEntry) =>
      (e.record as Record<string, unknown> | undefined)?.["validUntil"];
    expect(records(page).map((e) => [e.operation, e.recordId, validUntil(e)])).toEqual([
      ["update", los("s2")["id"], endedAt],
      ["update", los("s3")["id"], endedAt],
    ]);
  });
});

describe("the outbox schema", () => {
  it("refuses a delete with a snapshot or without a reason", async () => {
    const insert = (operation: string, snapshot: object | null, reason: string | null) => sql`
      INSERT INTO conditions.federation_outbox
        (operation, record_class, record_id, kind, domain, snapshot, tombstone_reason)
      VALUES (${operation}, 'situation', 'x', 'incident', 'road',
              ${snapshot === null ? null : sql.json(snapshot as never)}, ${reason})`;
    await expect(insert("delete", { id: "x" }, "withdrawn")).rejects.toThrow(/delete_shape/);
    await expect(insert("delete", null, null)).rejects.toThrow(/delete_shape/);
    await expect(insert("create", { id: "x" }, null)).resolves.toBeDefined();
  });
});
