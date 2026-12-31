import { productionRegistry } from "@openconditions/model-registry";
import type postgres from "postgres";
import { beforeEach, describe, expect, test } from "vitest";
import { journalSourceLiveness } from "../federation-liveness.js";
import {
  type FederationReconcileOptions,
  reconcileFederation,
  seedFederation,
} from "../federation-reconcile.js";
import { publishSources, syncEventPublication } from "../publication.js";
import type { SelectionFacts } from "../record-events.js";
import { type SourceEntry, syncSources } from "../sources.js";
import { writeRecord } from "../write-record.js";
import { tombstoneRecords } from "../write-records.js";
import { featureDraft, observationDraft, offerDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

type Rec = Record<string, unknown>;

let sql: postgres.Sql;
const registry = productionRegistry();
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:05:05.000Z";
const ctx = (now = T1) => ({ registry, instanceId: "test.local", now });

const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";
const PARKING = "de-parking";
const situationId = (local: string) => `oc:situation:${EVENTS}:${local}`;
const offerId = (local: string) => `oc:offer:${PARKING}:${local}`;

const source = (id: string, restricted: boolean): SourceEntry => ({
  id,
  domain: id === PARKING ? "parking" : "roads",
  format: "datex2",
  product: id === FLOW ? "flow" : "events",
  tier: "authoritative",
  country: id === PARKING ? "DE" : "NL",
  operator: id,
  license: "CC0-1.0",
  attribution: id,
  restricted,
  cadenceSec: 60,
  freshnessWindowSec: 600,
});

/** Brings the sources to a catalogue with the given ones restricted, a use held back restored. */
async function syncRestricted(...restricted: string[]) {
  await syncSources(
    sql,
    [EVENTS, FLOW, PARKING].map((id) => source(id, restricted.includes(id))),
    { restore: true },
  );
}

/** What the source's publication reflects; nothing for a source never published. */
async function publicationOf(id: string) {
  const [row] = await sql<
    { restricted: boolean; pending: boolean; version: number; repair_floor: number }[]
  >`
    SELECT restricted, pending, version::int AS version, repair_floor::int AS repair_floor
      FROM conditions.source_publication WHERE source_id = ${id}`;
  return row;
}
const basisOf = async (id: string) => (await publicationOf(id))?.restricted;
const pendingOf = async (id: string) => (await publicationOf(id))?.pending;

/** Takes every source as reconciled under its present flag. */
const settle = () => sql`
  UPDATE conditions.source_publication p SET restricted = s.restricted, pending = false
    FROM conditions.source s WHERE s.id = p.source_id`;

/** A reconcile stopped once a page of `source` has journalled more than `after` entries. */
async function interrupted(source: string, after: number) {
  const stop = new AbortController();
  return reconcile({
    batchSize: 2,
    signal: stop.signal,
    onBatch: (p) => {
      if (p.source === source && p.journalled > after) stop.abort();
    },
  });
}

async function write(draft: Rec, now = T1) {
  const result = await writeRecord(sql, { draft }, ctx(now));
  if (result.status === "rejected") throw new Error(JSON.stringify(result.issues));
}

async function tombstone(cls: "situation" | "feature" | "offer", id: string, reason: string) {
  const source = cls === "situation" ? EVENTS : cls === "offer" ? PARKING : FLOW;
  await publishSources(sql, [source], (publication) =>
    tombstoneRecords(publication, source, cls, [id], reason, ctx(T2)),
  );
}

interface Entry {
  operation: string;
  record_class: string;
  record_id: string;
  canonical_id: string | null;
  kind: string;
  domain: string;
  before: SelectionFacts | null;
  after: SelectionFacts | null;
  snapshot: Rec | null;
  tombstone_reason: string | null;
}

/** The journal as a subscriber reads it, without the cursor columns. */
async function journal(recordId?: string): Promise<Entry[]> {
  return sql<Entry[]>`
    SELECT operation, record_class, record_id, canonical_id, kind, domain, before, after,
           snapshot, tombstone_reason
      FROM conditions.federation_outbox
     WHERE ${recordId === undefined ? sql`true` : sql`record_id = ${recordId}`}
     ORDER BY seq`;
}

const operations = async (recordId: string) =>
  (await journal(recordId)).map((e) => [e.operation, e.tombstone_reason]);

const reconcile = (opts: FederationReconcileOptions = {}) => reconcileFederation(sql, opts);

const speedReading = (value: number, at: string) =>
  observationDraft("traffic.speed", { type: "quantity", value, unit: "km/h" }, { at });

const onDemand = (draft: Rec): Rec => ({
  ...draft,
  provenance: { ...(draft["provenance"] as Rec), accessMode: "on_demand" },
  freshness: { fetchedAt: T1, expiresAt: "2026-10-01T10:15:00.000Z" },
});

useStorageDatabase(registry, T1, (db) => {
  sql = db.sql;
});

beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.federation_outbox, conditions.source,
    conditions.source_publication CASCADE`;
  await sql`DELETE FROM conditions.federation_subscription`;
  await syncEventPublication(sql, ["situation", "feature", "offer"]);
  await syncRestricted();
});

describe("reconcileFederation", () => {
  test("events follow the operator's classes, whoever subscribes, and an erasure outlives them", async () => {
    await syncEventPublication(sql, []);
    // A peer that would take everything, readings by name and liveness.
    await sql`
      INSERT INTO conditions.federation_subscription
        (id, peer_id, filter, delivery_mode, created_at, updated_at, expires_at)
      VALUES ('all', 'peer-all', ${sql.json({ properties: ["traffic.speed"], sourceLiveness: true })},
              'pull', now(), now(), now() + interval '30 days')`;
    await write(situationDraft("held"));
    await write(featureDraft("site"));
    await write(speedReading(80, "2026-10-01T10:00:00Z"));
    expect(await seedFederation(sql)).toEqual({ journalled: 0, busy: [] });
    expect(await journal()).toEqual([]);

    await syncEventPublication(sql, ["situation"]);
    expect(await seedFederation(sql)).toEqual({ journalled: 1, busy: [] });
    expect(await seedFederation(sql)).toEqual({ journalled: 0, busy: [] });
    await write(speedReading(70, "2026-10-01T10:05:00Z"), T2);
    expect(await journalSourceLiveness(sql, FLOW)).toBe(true);
    expect((await journal()).map((e) => [e.operation, e.record_class])).toEqual([
      ["create", "situation"],
      ["liveness", null],
    ]);

    // No longer published: its changes stay here, its end goes out to those told of it.
    await syncEventPublication(sql, []);
    await write(situationDraft("held", { certainty: "possible" }), T2);
    await tombstone("situation", situationId("held"), "rights_revoked");
    expect(await operations(situationId("held"))).toEqual([["delete", "rights_revoked"]]);
  });

  test("a source turning restricted journals a delete for each live record it had journalled", async () => {
    await write(situationDraft("a"));
    await write(situationDraft("b"));
    await write(situationDraft("c"));
    await write(speedReading(80, "2026-10-01T10:00:00Z"));
    await write(offerDraft("p1"));
    await tombstone("situation", situationId("b"), "cancelled");

    await syncRestricted(EVENTS, FLOW);
    // Ended while the source is restricted: the capture journalled nothing.
    await tombstone("situation", situationId("c"), "expired");
    // A new revision while restricted is not journalled either.
    await write(situationDraft("a", { headline: [{ lang: "nl", text: "Ongeval A2" }] }), T2);

    const result = await reconcile();
    expect(result).toEqual({
      sources: [EVENTS, FLOW],
      journalled: 2,
      settled: [EVENTS, FLOW],
    });
    expect(await operations(situationId("a"))).toEqual([
      ["create", null],
      ["delete", "withdrawn"],
    ]);
    // Already retracted by its own tombstone: not again.
    expect(await operations(situationId("b"))).toEqual([
      ["create", null],
      ["delete", "cancelled"],
    ]);
    // Ended unjournalled: the delete carries its own reason.
    expect(await operations(situationId("c"))).toEqual([
      ["create", null],
      ["delete", "expired"],
    ]);
    const [deleted] = (await journal(situationId("a"))).slice(-1);
    expect(deleted).toMatchObject({
      record_class: "situation",
      kind: "incident",
      domain: "roads",
      snapshot: null,
      // Who could see it while its source was public.
      before: { bbox: [4.9, 52.37, 4.9, 52.37], priority: true },
      after: null,
    });
    const [stored] = await sql<{ canonical_id: string }[]>`
      SELECT canonical_id FROM conditions.situation WHERE id = ${situationId("a")}`;
    expect(deleted!.canonical_id).toBe(stored!.canonical_id);
    // No event says who may see the readings now: no version from before the
    // flip can be told what changed since.
    const flow = (await publicationOf(FLOW))!;
    expect(flow).toMatchObject({ restricted: true, pending: false, version: 2, repair_floor: 2 });
    // The unchanged source is left alone.
    expect(await operations(offerId("p1"))).toEqual([["create", null]]);
    expect(await basisOf(EVENTS)).toBe(true);
    expect(await basisOf(FLOW)).toBe(true);
    expect(await publicationOf(PARKING)).toMatchObject({ restricted: false, repair_floor: 0 });

    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
  });

  test("a source turning restricted journals no delete of a record no peer can hold", async () => {
    await syncEventPublication(sql, []);
    await write(situationDraft("unseen"));
    await syncRestricted(EVENTS);
    expect(await reconcile()).toMatchObject({ journalled: 0, settled: [EVENTS] });
    expect(await journal()).toEqual([]);
  });

  test("a source turning unrestricted journals a create snapshot for each live record", async () => {
    // What the capture journals of each class while the sources are public.
    await write(situationDraft("a"));
    await write(featureDraft("s1"));
    await write(offerDraft("p1"));
    await write(speedReading(80, "2026-10-01T10:00:00Z"));
    const captured = await journal();
    expect(captured.map((e) => e.record_class).sort()).toEqual(["feature", "offer", "situation"]);

    // The same records under restricted sources, settled so: nothing journalled.
    await syncRestricted(EVENTS, FLOW, PARKING);
    await settle();
    await sql`TRUNCATE conditions.federation_outbox`;
    await write(situationDraft("ended"));
    await tombstone("situation", situationId("ended"), "withdrawn");

    await syncRestricted();
    // Written after the flip: the capture journals it, the reconcile does not repeat it.
    await write(situationDraft("late"));

    const result = await reconcile();
    expect(result).toEqual({
      sources: [PARKING, EVENTS, FLOW],
      journalled: 3,
      settled: [PARKING, EVENTS, FLOW],
    });
    const reconciled = await journal();
    const late = reconciled.filter((e) => e.record_id === situationId("late"));
    expect(late.map((e) => e.operation)).toEqual(["create"]);
    expect(reconciled.filter((e) => e.record_id === situationId("ended"))).toEqual([]);
    // Each create is the entry the capture writes of the record.
    const byId = (entries: Entry[]) =>
      entries
        .filter((e) => e.record_id !== situationId("late"))
        .sort((x, y) => x.record_id.localeCompare(y.record_id));
    expect(byId(reconciled)).toEqual(byId(captured).map((e) => ({ ...e, operation: "create" })));
    expect(await basisOf(EVENTS)).toBe(false);

    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
  });

  test("a source turning unrestricted journals nothing of a class without events", async () => {
    await syncRestricted(EVENTS);
    await settle();
    await write(situationDraft("a"));
    await syncEventPublication(sql, []);
    await syncRestricted();
    expect(await reconcile()).toMatchObject({ journalled: 0, settled: [EVENTS] });
    expect(await journal()).toEqual([]);
  });

  test("an interrupted reconcile resumes on the next run and does not repeat settled sources", async () => {
    await write(offerDraft("p1"));
    for (const local of ["a", "b", "c", "d", "e"]) await write(situationDraft(local));
    await syncRestricted(EVENTS, PARKING);

    const first = await interrupted(EVENTS, 1);
    expect(first.sources).toEqual([PARKING, EVENTS]);
    expect(first.settled).toEqual([PARKING]);
    expect(first.journalled).toBe(3);
    expect(await basisOf(PARKING)).toBe(true);
    expect(await pendingOf(PARKING)).toBe(false);
    expect(await basisOf(EVENTS)).toBe(false);
    expect(await pendingOf(EVENTS)).toBe(true);

    // Still restricted: the deletes resume where the first run stopped.
    const second = await reconcile({ batchSize: 2 });
    expect(second).toEqual({ sources: [EVENTS], journalled: 3, settled: [EVENTS] });
    expect(await pendingOf(EVENTS)).toBe(false);
    for (const local of ["a", "b", "c", "d", "e"]) {
      expect(await operations(situationId(local))).toEqual([
        ["create", null],
        ["delete", "withdrawn"],
      ]);
    }
    expect(await operations(offerId("p1"))).toEqual([
      ["create", null],
      ["delete", "withdrawn"],
    ]);
    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
  });

  test("a reconcile interrupted mid-retraction and flipped back re-journals the retracted records", async () => {
    for (const local of ["a", "b", "c", "d", "e"]) await write(situationDraft(local));
    await syncRestricted(EVENTS);
    const first = await interrupted(EVENTS, 1);
    expect(first).toMatchObject({ journalled: 2, settled: [] });
    expect(await pendingOf(EVENTS)).toBe(true);

    // The catalogue turns the source public again: its basis matches the flag.
    await syncRestricted();
    expect(await basisOf(EVENTS)).toBe(false);

    expect(await reconcile()).toEqual({ sources: [EVENTS], journalled: 2, settled: [EVENTS] });
    for (const local of ["a", "b"]) {
      expect(await operations(situationId(local))).toEqual([
        ["create", null],
        ["delete", "withdrawn"],
        ["create", null],
      ]);
    }
    for (const local of ["c", "d", "e"]) {
      expect(await operations(situationId(local))).toEqual([["create", null]]);
    }
    expect(await pendingOf(EVENTS)).toBe(false);
    expect(await basisOf(EVENTS)).toBe(false);
    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
  });

  test("an unchanged source journals nothing", async () => {
    await write(situationDraft("a"));
    await write(featureDraft("s1"));
    const before = await journal();
    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
    expect(await journal()).toEqual(before);
  });

  test("a source never published has nothing to correct", async () => {
    await write(situationDraft("a"));
    await syncRestricted(EVENTS, PARKING);
    const before = await journal();

    expect(await reconcile()).toEqual({ sources: [EVENTS], journalled: 1, settled: [EVENTS] });
    const after = await journal();
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map((e) => [e.operation, e.record_id])).toEqual([
      ["delete", situationId("a")],
    ]);
    expect(await publicationOf(PARKING)).toBeUndefined();
    // Its first change is published under the flag it has then.
    await write(offerDraft("p1"));
    expect(await publicationOf(PARKING)).toMatchObject({ restricted: true, pending: false });
    expect(await reconcile()).toEqual({ sources: [], journalled: 0, settled: [] });
  });

  test("a record the source gained after turning restricted is never journalled, before or while the reconcile runs", async () => {
    for (const local of ["a", "b", "c"]) await write(situationDraft(local));
    await syncRestricted(EVENTS);
    await write(situationDraft("d-before"));

    expect(await interrupted(EVENTS, 1)).toMatchObject({ journalled: 2, settled: [] });
    await write(situationDraft("e-while"));
    expect(await reconcile({ batchSize: 2 })).toEqual({
      sources: [EVENTS],
      journalled: 1,
      settled: [EVENTS],
    });

    for (const local of ["a", "b", "c"]) {
      expect(await operations(situationId(local))).toEqual([
        ["create", null],
        ["delete", "withdrawn"],
      ]);
    }
    // Erased while restricted: still nothing a peer could have held.
    await tombstone("situation", situationId("e-while"), "rights_revoked");
    expect(await operations(situationId("d-before"))).toEqual([]);
    expect(await operations(situationId("e-while"))).toEqual([]);
  });

  test("a long-lived record whose entries were pruned is still retracted", async () => {
    await write(situationDraft("kept"));
    await write(situationDraft("erased"));
    // Past the outbox retention floor, while a peer still holds both.
    await sql`TRUNCATE conditions.federation_outbox`;
    await syncRestricted(EVENTS);

    await tombstone("situation", situationId("erased"), "rights_revoked");
    expect(await operations(situationId("erased"))).toEqual([["delete", "rights_revoked"]]);
    expect(await reconcile()).toMatchObject({ journalled: 1, settled: [EVENTS] });
    expect(await operations(situationId("kept"))).toEqual([["delete", "withdrawn"]]);
    expect(await operations(situationId("erased"))).toEqual([["delete", "rights_revoked"]]);
  });

  test("on-demand records are never journalled either way", async () => {
    await write(onDemand(situationDraft("answer")));
    await write(onDemand(offerDraft("answer")));
    expect(await journal()).toEqual([]);

    await syncRestricted(EVENTS, PARKING);
    expect(await reconcile()).toMatchObject({ journalled: 0, settled: [PARKING, EVENTS] });
    expect(await journal()).toEqual([]);

    await syncRestricted();
    expect(await reconcile()).toMatchObject({ journalled: 0, settled: [PARKING, EVENTS] });
    expect(await journal()).toEqual([]);
  });
});

describe("a source restricted since it was added", () => {
  beforeEach(async () => {
    await sql`DELETE FROM conditions.source WHERE id = ${EVENTS}`;
    await syncRestricted(EVENTS);
    await settle();
  });

  test("an erasure of its record journals nothing", async () => {
    await write(situationDraft("a"));
    await tombstone("situation", situationId("a"), "rights_revoked");
    expect(await journal()).toEqual([]);
  });

  test("turned public and back, it retracts what it shared and nothing it gained since", async () => {
    await write(situationDraft("restricted-1"));
    await syncRestricted();
    await reconcile();
    await write(situationDraft("public-1"));
    await syncRestricted(EVENTS);
    await write(situationDraft("restricted-2"));
    expect(await reconcile()).toMatchObject({ journalled: 2, settled: [EVENTS] });
    for (const local of ["restricted-1", "public-1"]) {
      expect(await operations(situationId(local))).toEqual([
        ["create", null],
        ["delete", "withdrawn"],
      ]);
    }
    expect(await operations(situationId("restricted-2"))).toEqual([]);
  });
});

describe("restricted_since", () => {
  async function since(id: string): Promise<Date | null> {
    const [row] = await sql<{ restricted_since: Date | null }[]>`
      SELECT restricted_since FROM conditions.source WHERE id = ${id}`;
    return row!.restricted_since;
  }

  test("is when a source turned restricted, kept while it stays so, and cleared when public", async () => {
    expect(await since(EVENTS)).toBeNull();
    await syncRestricted(EVENTS);
    const turned = await since(EVENTS);
    expect(turned).toBeInstanceOf(Date);
    await syncRestricted(EVENTS);
    expect(await since(EVENTS)).toEqual(turned);
    await syncRestricted();
    expect(await since(EVENTS)).toBeNull();
  });

  test("is a source's creation when it is added restricted", async () => {
    await sql`DELETE FROM conditions.source WHERE id = ${EVENTS}`;
    const [row] = await sql<{ before: Date }[]>`SELECT clock_timestamp() AS before`;
    await syncRestricted(EVENTS);
    expect((await since(EVENTS))!.getTime()).toBeGreaterThanOrEqual(row!.before.getTime());
  });
});
