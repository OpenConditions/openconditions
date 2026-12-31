import { productionRegistry } from "@openconditions/model-registry";
import type { TestDatabase } from "@openconditions/test-database";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { rekeyCrowdSeries } from "../canonical-view.js";
import {
  CROWD_SOURCE_ID,
  confirmUnchanged,
  openSourcePublication,
  publishSources,
  type SourcePublication,
  syncEventPublication,
} from "../publication.js";
import { storeEvidence } from "../published-rows.js";
import { type SourceEntry, syncSources } from "../sources.js";
import { sweepRecords } from "../sweep.js";
import { writeRecord } from "../write-record.js";
import {
  type SnapshotDrafts,
  type WriteContext,
  writeSnapshot,
  writeSnapshotIn,
} from "../write-records.js";
import { featureDraft, firePixel, observationDraft, situationDraft } from "./drafts.js";
import { useStorageDatabase } from "./storage-database.integration.js";

type Rec = Record<string, unknown>;

const registry = productionRegistry();
const T1 = "2026-10-01T10:00:05.000Z";
const T2 = "2026-10-01T10:05:05.000Z";
const EVENTS = "nl-ndw-events";
const FLOW = "nl-ndw-flow";
const FIRES = "nasa-firms-viirs-fires";

let db: TestDatabase;
let sql: postgres.Sql;
/** A second client, for the other side of a race. */
let other: postgres.Sql;

const ctx = (now = T1, over: Partial<WriteContext> = {}): WriteContext => ({
  registry,
  instanceId: "test.local",
  now,
  complete: false,
  ...over,
});
const incident = (local: string, over: Rec = {}) => situationDraft(local, over);
const at = (lon: number, lat: number) => ({
  location: {
    ...(situationDraft("x")["location"] as Rec),
    geometry: { type: "Point", coordinates: [lon, lat] },
  },
});
const speed = (value: number, instant = "2026-10-01T10:00:00.000Z", site = "s1") =>
  observationDraft("traffic.speed", { type: "quantity", value, unit: "km/h" }, {
    at: instant,
    aggregation: "mean",
    subject: { kind: "feature", featureId: `oc:feature:${FLOW}:${site}` },
  } as never);

const store = (publication: SourcePublication, source: string, drafts: SnapshotDrafts, now = T1) =>
  writeSnapshotIn(publication, source, drafts, ctx(now)).then((summary) => {
    if (summary.rejected.length > 0) throw new Error(JSON.stringify(summary.rejected[0]));
  });

interface PublicationRow {
  version: number;
  repair_floor: number;
  events_since: Record<string, number>;
}
async function publicationOf(source: string): Promise<PublicationRow | undefined> {
  const [row] = await sql<PublicationRow[]>`
    SELECT version::int AS version, repair_floor::int AS repair_floor, events_since
      FROM conditions.source_publication WHERE source_id = ${source}`;
  return row;
}

interface EventRow {
  version: number;
  ordinal: number;
  operation: string;
  id: string;
  revision: number;
  txid: string;
  before: Rec | null;
  after: Rec | null;
  snapshot: Rec | null;
}
/** A source's events in its own order. */
const eventsOf = (source: string) => sql<EventRow[]>`
  SELECT version::int AS version, ordinal, operation, split_part(record_id, ':', 4) AS id, revision,
         txid::text AS txid, before, after, snapshot
    FROM conditions.federation_outbox WHERE source_id = ${source} ORDER BY version, ordinal`;

const source = (id: string, over: Partial<SourceEntry> = {}): SourceEntry => ({
  id,
  domain: "roads",
  format: "datex2",
  product: "events",
  tier: "authoritative",
  country: "NL",
  operator: id,
  license: "CC0-1.0",
  attribution: id,
  restricted: false,
  cadenceSec: 60,
  freshnessWindowSec: 600,
  ...over,
});

/** A promise settled by hand, to hold one side of a race. */
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}

/** Waits until another session waits for the advisory lock of `source`. */
const waiting = (src: string) =>
  expect
    .poll(
      async () =>
        (
          await sql`SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
            AND objid = (hashtext(${src})::bigint & 4294967295)::oid
            AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
        ).length,
      { timeout: 5000, interval: 20 },
    )
    .toBe(1);

useStorageDatabase(registry, T1, (made) => {
  db = made;
  sql = db.sql;
});
beforeAll(() => {
  other = postgres(db.url, { max: 2, onnotice: () => {}, connection: { lock_timeout: 5000 } });
});
afterAll(async () => {
  await other?.end();
});
beforeEach(async () => {
  await sql`TRUNCATE conditions.situation, conditions.feature, conditions.offer,
    conditions.observation_latest, conditions.observation, conditions.federation_outbox,
    conditions.federation_subscription, conditions.source_publication,
    conditions.source_confirmation, conditions.source_status, conditions.source,
    conditions.report_evidence, conditions.sub_claim CASCADE`;
  await syncEventPublication(sql, ["situation"]);
});

describe("a source's versions", () => {
  it("follow commits, though the later writer took its transaction id first", async () => {
    const idTaken = gate();
    const committed = gate();
    const late = sql.begin(async (tx) => {
      await tx`SELECT pg_current_xact_id()`;
      idTaken.open();
      await committed.opened;
      const publication = await openSourcePublication(tx, [EVENTS]);
      await store(publication, EVENTS, { situations: [incident("a", at(4.8, 52.3))] }, T2);
    });
    await idTaken.opened;
    await writeSnapshot(other, EVENTS, { situations: [incident("a")] }, ctx());
    committed.open();
    await late;

    const events = await eventsOf(EVENTS);
    expect(events.map((e) => [e.version, e.ordinal, e.operation, e.revision])).toEqual([
      [1, 1, "create", 1],
      [2, 1, "update", 2],
    ]);
    // The order of transaction ids would have told the revisions backwards.
    expect(BigInt(events[1]!.txid)).toBeLessThan(BigInt(events[0]!.txid));
  });

  it("are read after the lock: a waiting writer continues from what the holder committed", async () => {
    const written = gate();
    const release = gate();
    const holder = publishSources(sql, [EVENTS], async (publication) => {
      await store(publication, EVENTS, { situations: [incident("a")] });
      written.open();
      await release.opened;
    });
    await written.opened;
    const second = writeSnapshot(other, EVENTS, { situations: [incident("b")] }, ctx());
    await waiting(EVENTS);
    release.open();
    await Promise.all([holder, second]);
    const rows = await sql`SELECT split_part(id, ':', 4) AS id, publication_version::int AS version,
      row_number() OVER (ORDER BY position)::int AS place FROM conditions.situation ORDER BY position`;
    expect(rows).toEqual([
      { id: "a", version: 1, place: 1 },
      { id: "b", version: 2, place: 2 },
    ]);
  });

  it("are given back by a rollback, with the rows, the events and the other source's", async () => {
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx());
    const failed = publishSources(sql, [FLOW, EVENTS], async (publication) => {
      await store(publication, EVENTS, { situations: [incident("lost")] });
      await store(publication, FLOW, { observations: [speed(80)] });
      throw new Error("the poll failed");
    });
    await expect(failed).rejects.toThrow("the poll failed");
    expect(await publicationOf(EVENTS)).toMatchObject({ version: 1 });
    expect(await publicationOf(FLOW)).toBeUndefined();

    await writeSnapshot(sql, EVENTS, { situations: [incident("b")] }, ctx(T2));
    const events = await eventsOf(EVENTS);
    expect(events.map((e) => [e.version, e.ordinal, e.id])).toEqual([
      [1, 1, "a"],
      [2, 1, "b"],
    ]);
  });

  it("are one per transaction, with every event of it in an unbroken run", async () => {
    await publishSources(sql, [EVENTS], async (publication) => {
      await store(publication, EVENTS, { situations: [incident("a"), incident("b")] });
      await store(publication, EVENTS, { situations: [incident("a", at(5, 52))] }, T2);
    });
    const events = await eventsOf(EVENTS);
    expect(events.map((e) => [e.version, e.ordinal, e.id, e.revision])).toEqual([
      [1, 1, "a", 1],
      [1, 2, "b", 1],
      [1, 3, "a", 2],
    ]);
  });

  it("belong to the sources a publication named, once per transaction", async () => {
    await expect(
      publishSources(sql, [EVENTS], (publication) =>
        store(publication, FLOW, { observations: [speed(80)] }),
      ),
    ).rejects.toThrow("source nl-ndw-flow is not part of this publication");
    await expect(
      sql.begin(async (tx) => {
        await openSourcePublication(tx, [EVENTS]);
        await openSourcePublication(tx, [EVENTS]);
      }),
    ).rejects.toThrow("already has a publication");
  });
});

describe("the locks of a publication", () => {
  it("are taken in one order whoever names them, so overlapping publications never deadlock", async () => {
    const names = [EVENTS, FLOW, FIRES, CROWD_SOURCE_ID, "de-parking"];
    const rounds = Array.from({ length: 24 }, (_, i) => {
      const client = i % 2 === 0 ? sql : other;
      const ids = i % 2 === 0 ? names : names.toReversed();
      return publishSources(client, ids, (publication) => publication.tx`SELECT pg_sleep(0.002)`);
    });
    await expect(Promise.all(rounds)).resolves.toHaveLength(24);
  });

  it("let a relink and a vote on the same crowd reading wait for each other and both stand", async () => {
    const draft = observationDraft(
      "fuel.price",
      { type: "money", amount: "1.879", currency: "EUR", per: "L" },
      { sourceId: "crowd", subject: { kind: "feature", featureId: "site", componentKey: "e5" } },
    );
    const provenance = { ...(draft["provenance"] as Rec), origin: "crowd", sourceFormat: "crowd" };
    const written = await writeRecord(sql, { draft: { ...draft, provenance } }, ctx());
    expect(written.status).toBe("updated");
    const [row] = await sql<{ series_id: string }[]>`
      SELECT series_id::text AS series_id FROM conditions.observation_latest`;
    const site = (key: string) => ({
      canonicalFeatureId: "site",
      survivorId: "site",
      memberIds: ["site"],
      components: [{ kind: "fuel_product", key, members: [{ featureId: "site", key: "e5" }] }],
    });

    const voted = gate();
    const release = gate();
    // The vote holds the crowd's lock while the relink, under its own source's, comes to need it.
    const vote = publishSources(other, [CROWD_SOURCE_ID], async (publication) => {
      await storeEvidence(
        publication,
        CROWD_SOURCE_ID,
        { seriesId: row!.series_id },
        {
          state: "corroborated",
          confidenceScore: 0.8,
          corroborations: 1,
          expiresAt: "2026-10-01T12:00:00.000Z",
        },
      );
      voted.open();
      await release.opened;
    });
    await voted.opened;
    const relink = publishSources(sql, [FLOW], (publication) =>
      rekeyCrowdSeries(publication, registry, [site("e5")], [site("sp95")], {
        instanceId: "test.local",
        now: T2,
      }),
    );
    await waiting(CROWD_SOURCE_ID);
    release.open();
    await vote;
    expect(await relink).toEqual({ moved: 1, dropped: 0 });

    const rows = await sql`SELECT component_key, evidence_state, corroborations,
      publication_version::int AS version FROM conditions.observation_latest`;
    expect(rows).toEqual([
      { component_key: "sp95", evidence_state: "corroborated", corroborations: 1, version: 3 },
    ]);
  });
});

describe("a row's position", () => {
  it("is handed out one at a time, so no session holds a block of lower ones back", async () => {
    const sequences = await sql`
      SELECT c.relname AS name, s.seqcache::int AS cache, s.seqincrement::int AS step, s.seqcycle AS cycles
        FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
       WHERE c.relnamespace = 'conditions'::regnamespace
         AND c.relname ~ '^((situation|feature|offer)_position|observation_latest_series_id)_seq$'
       ORDER BY 1`;
    expect(sequences).toEqual(
      [
        "feature_position_seq",
        "observation_latest_series_id_seq",
        "offer_position_seq",
        "situation_position_seq",
      ].map((name) => ({ name, cache: 1, step: 1, cycles: false })),
    );
  });

  it("rises with the source's commits from any connection, and stays through every change", async () => {
    for (let i = 0; i < 6; i++) {
      const client = i % 2 === 0 ? sql : other;
      await writeSnapshot(client, EVENTS, { situations: [incident(`s${i}`)] }, ctx());
      await writeSnapshot(client, FLOW, { observations: [speed(80, undefined, `s${i}`)] }, ctx());
    }
    const places = () => sql`
      SELECT id AS row, position::int AS place FROM conditions.situation
      UNION ALL SELECT subject_key, series_id::int FROM conditions.observation_latest
      ORDER BY 1`;
    const before = await places();
    for (const table of ["situation", "observation_latest"]) {
      const inOrder = await sql.unsafe(
        `SELECT publication_version::int AS v FROM conditions.${table}
          ORDER BY ${table === "situation" ? "position" : "series_id"}`,
      );
      expect(inOrder.map((r) => r["v"])).toEqual([1, 2, 3, 4, 5, 6]);
    }
    await writeSnapshot(sql, EVENTS, { situations: [incident("s0", at(5, 52))] }, ctx(T2));
    await writeSnapshot(sql, FLOW, { observations: [speed(70, T1, "s0")] }, ctx(T2));
    expect(await places()).toEqual(before);
  });

  it("is new for a record that comes back after its row was purged", async () => {
    const place = async () =>
      (
        await sql`SELECT position::int AS place, publication_version::int AS version, revision
        FROM conditions.situation`
      )[0] as { place: number; version: number; revision: number };
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx());
    const first = await place();
    await writeSnapshot(sql, EVENTS, { situations: [] }, ctx(T2, { complete: true }));
    // Ended and still stored: the same row, wherever a reader is in its walk.
    expect(await place()).toMatchObject({ place: first.place, version: 2 });
    await sweepRecords(sql, {
      registry,
      instanceId: "test.local",
      now: "2026-10-20T00:00:00.000Z",
      maxAgeSec: 3600,
      historyDays: 7,
    });
    expect(await sql`SELECT 1 FROM conditions.situation`).toEqual([]);
    // A reader that had not read version 2 can no longer be told how it ended.
    expect(await publicationOf(EVENTS)).toMatchObject({ version: 2, repair_floor: 2 });

    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx(T2));
    const again = await place();
    expect(again.place).toBeGreaterThan(first.place);
    expect(again).toMatchObject({ version: 3, revision: 1 });
  });
});

describe("a cleanup of many sources", () => {
  it("moves each source's own floor, and leaves one whose lock is held to the next run", async () => {
    for (const src of [EVENTS, "de-events"]) {
      const drafts = ["a", "b"].map((local) => {
        const draft = incident(local);
        const provenance = { ...(draft["provenance"] as Rec), sourceId: src };
        return { ...draft, id: `oc:situation:${src}:${local}`, provenance };
      });
      await writeSnapshot(sql, src, { situations: drafts }, ctx());
      await writeSnapshot(
        sql,
        src,
        { situations: drafts.slice(0, 1) },
        ctx(T2, { complete: true }),
      );
    }
    const impatient = postgres(db.url, {
      max: 1,
      onnotice: () => {},
      connection: { lock_timeout: 100 },
    });
    const holder = await sql.reserve();
    const sweep = () =>
      sweepRecords(impatient, {
        registry,
        instanceId: "test.local",
        now: "2026-10-20T00:00:00.000Z",
        // Only the purge has anything to do: both sources count as polled.
        maxAgeSec: 90 * 86_400,
        historyDays: 7,
      });
    try {
      for (const src of [EVENTS, "de-events"]) {
        await sql`INSERT INTO conditions.source_status (source, last_success_at, freshness_window_sec)
          VALUES (${src}, ${T2}, 600)`;
      }
      await holder`SELECT pg_advisory_lock(hashtext('de-events'))`;
      expect(await sweep()).toMatchObject({ purged: 1, busy: 1 });
      expect(await publicationOf(EVENTS)).toMatchObject({ version: 2, repair_floor: 2 });
      expect(await publicationOf("de-events")).toMatchObject({ version: 2, repair_floor: 0 });
      await holder`SELECT pg_advisory_unlock(hashtext('de-events'))`;
      expect(await sweep()).toMatchObject({ purged: 1, busy: 0 });
      expect(await publicationOf("de-events")).toMatchObject({ version: 2, repair_floor: 2 });
    } finally {
      await holder`SELECT pg_advisory_unlock_all()`;
      holder.release();
      await impatient.end();
    }
  });
});

describe("events", () => {
  it("tell who could see a record before and after, so an area it left learns no more", async () => {
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx());
    await writeSnapshot(sql, EVENTS, { situations: [incident("a", at(13.4, 52.5))] }, ctx(T2));
    await writeSnapshot(sql, EVENTS, { situations: [] }, ctx(T2, { complete: true }));
    const events = await eventsOf(EVENTS);
    const amsterdam = { bbox: [4.9, 52.37, 4.9, 52.37], priority: true };
    const berlin = { bbox: [13.4, 52.5, 13.4, 52.5], priority: true };
    expect(events.map((e) => [e.operation, e.before, e.after])).toEqual([
      ["create", null, amsterdam],
      ["update", amsterdam, berlin],
      ["delete", berlin, null],
    ]);
    expect(events[2]!.snapshot).toBeNull();
  });

  it("keep what the public could see: no reporter, and extras only of a source that shares them", async () => {
    const extras = { extras: { note: "x" } };
    await syncSources(sql, [source(EVENTS, { extrasAllow: ["note"] })]);
    await writeSnapshot(sql, EVENTS, { situations: [incident("a", extras)] }, ctx());
    await syncSources(sql, [source(EVENTS, { extrasAllow: ["note"], extrasFederate: true })]);
    await writeSnapshot(sql, EVENTS, { situations: [incident("b", extras)] }, ctx(T2));
    const events = await eventsOf(EVENTS);
    expect(events.map((e) => e.snapshot!["extras"])).toEqual([undefined, { note: "x" }]);
  });

  it("are not made of a record whose terms are not public, nor of a restricted source's", async () => {
    await syncSources(sql, [source(EVENTS, { restricted: true }), source(FLOW)]);
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx());
    expect(await publicationOf(EVENTS)).toMatchObject({ version: 1 });
    await syncSources(sql, [source(EVENTS), source(FLOW)]);
    const closed = incident("b");
    const provenance = {
      ...(closed["provenance"] as Rec),
      attribution: { provider: "Closed", license: "NOASSERTION" },
    };
    await writeSnapshot(sql, EVENTS, { situations: [{ ...closed, provenance }] }, ctx());
    expect(await eventsOf(EVENTS)).toEqual([]);
  });

  it("start with the version a class was published from", async () => {
    await syncEventPublication(sql, ["situation"]);
    const site = (lanes: number) => ({ features: [featureDraft("s1", lanes)] });
    await writeSnapshot(sql, FLOW, site(1), ctx());
    await syncEventPublication(sql, ["situation", "feature"]);
    await writeSnapshot(sql, FLOW, site(2), ctx(T2));
    await writeSnapshot(sql, FLOW, site(3), ctx(T2));
    expect((await publicationOf(FLOW))!.events_since).toEqual({ situation: 1, feature: 2 });
    expect((await eventsOf(FLOW)).map((e) => e.version)).toEqual([2, 3]);
    // Published anew, its history starts anew too.
    await syncEventPublication(sql, ["situation"]);
    await writeSnapshot(sql, FLOW, site(1), ctx(T2));
    await syncEventPublication(sql, ["situation", "feature"]);
    await writeSnapshot(sql, FLOW, site(2), ctx(T2));
    expect((await publicationOf(FLOW))!.events_since).toEqual({ situation: 1, feature: 5 });
  });

  it("are never made of a reading, however broad a live subscription is", async () => {
    await syncEventPublication(sql, ["situation", "feature", "offer"]);
    await syncSources(sql, [source(FLOW, { product: "flow" }), source(FIRES)]);
    await sql`
      INSERT INTO conditions.federation_subscription
        (id, peer_id, filter, delivery_mode, created_at, updated_at, expires_at)
      VALUES ('broad', 'peer', ${sql.json({ classes: ["observation"], properties: ["traffic.speed", "fire.frp"] })},
              'pull', now(), now(), now() + interval '30 days')`;
    for (let i = 0; i < 3; i++) {
      const instant = `2026-10-01T10:0${i}:00.000Z`;
      const readings = Array.from({ length: 50 }, (_, n) => speed(60 + i, instant, `s${n}`));
      await writeSnapshot(sql, FLOW, { observations: readings }, ctx(instant));
    }
    await writeSnapshot(sql, FIRES, { observations: [firePixel(20, 40, T1)] }, ctx());
    expect(await sql`SELECT 1 FROM conditions.federation_outbox`).toEqual([]);
    expect(await publicationOf(FLOW)).toMatchObject({ version: 3 });
    await expect(
      sql`INSERT INTO conditions.federation_outbox
        (source_id, version, ordinal, operation, record_class, record_id, kind, domain, revision, snapshot, after)
        VALUES (${FLOW}, 9, 1, 'create', 'observation', 'r', 'observation', 'roads', 1, '{}', '{}')`,
    ).rejects.toMatchObject({ constraint_name: "federation_outbox_record_class_check" });
  });

  it.each([
    ["federation_outbox_event_check", { version: null }],
    ["federation_outbox_event_check", { operation: "liveness" }],
    ["federation_outbox_selection_check", { after: null }],
    ["federation_outbox_selection_check", { operation: "update" }],
    ["federation_outbox_delete_shape_check", { snapshot: null }],
    ["federation_outbox_delete_shape_check", { tombstone_reason: "withdrawn" }],
  ])("are refused by %s with %o", async (constraint_name, over) => {
    const row = {
      source_id: EVENTS,
      version: 1,
      ordinal: 1,
      operation: "create",
      record_class: "situation",
      record_id: "r",
      kind: "incident",
      domain: "roads",
      revision: 1,
      snapshot: sql.json({}),
      tombstone_reason: null,
      after: sql.json({}),
      ...over,
    };
    await expect(
      sql`INSERT INTO conditions.federation_outbox ${sql(row as never)}`,
    ).rejects.toMatchObject({ constraint_name });
  });
});

describe("what an accepted poll confirms", () => {
  const confirmed = (src: string) => sql`
    SELECT scope, version::int AS version, polled_at FROM conditions.source_confirmation
     WHERE source_id = ${src} ORDER BY scope`;

  it("is the scopes it stated in full, at the version it left", async () => {
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx(T1, { complete: true }));
    expect(await confirmed(EVENTS)).toEqual([
      { scope: "situation", version: 1, polled_at: new Date(T1) },
    ]);
    // Unchanged: no row is written, and what stands is known to stand.
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx(T2, { complete: true }));
    expect(await publicationOf(EVENTS)).toMatchObject({ version: 1 });
    expect(await confirmed(EVENTS)).toEqual([
      { scope: "situation", version: 1, polled_at: new Date(T2) },
    ]);
  });

  it("is nothing for a partial poll, a rejected draft or a snapshot rebuilt from what is stored", async () => {
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx());
    const bad = incident("bad", { severity: { label: "terrible" } });
    const complete = ctx(T1, { complete: true });
    await writeSnapshot(sql, EVENTS, { situations: [incident("a"), bad] }, complete);
    await writeSnapshot(
      sql,
      EVENTS,
      { situations: [incident("a")] },
      { ...complete, rebuilt: true },
    );
    await writeSnapshot(sql, FLOW, { observations: [speed(80)] }, complete);
    expect(await sql`SELECT 1 FROM conditions.source_confirmation`).toEqual([]);
  });

  it("is said again by an unchanged answer, only for what the last accepted poll confirmed", async () => {
    const accepted = (src: string, polledAt: string) => sql`
      INSERT INTO conditions.source_status (source, last_publication_at, freshness_window_sec)
      VALUES (${src}, ${polledAt}, 600)
      ON CONFLICT (source) DO UPDATE SET last_publication_at = excluded.last_publication_at`;
    const T3 = "2026-10-01T10:10:05.000Z";
    await writeSnapshot(sql, EVENTS, { situations: [incident("a")] }, ctx(T1, { complete: true }));
    await accepted(EVENTS, T1);
    await confirmUnchanged(sql, EVENTS, ["state"], T2);
    expect(await confirmed(EVENTS)).toMatchObject([{ polled_at: new Date(T1) }]);
    await confirmUnchanged(sql, EVENTS, ["situation", "state"], T2);
    expect(await confirmed(EVENTS)).toMatchObject([{ polled_at: new Date(T2) }]);
    // A later poll stated part of the source: its repetition says nothing of the rest.
    await writeSnapshot(
      sql,
      EVENTS,
      { situations: [incident("b")] },
      ctx("2026-10-01T10:07:05.000Z"),
    );
    await accepted(EVENTS, "2026-10-01T10:07:05.000Z");
    await confirmUnchanged(sql, EVENTS, ["situation"], T3);
    expect(await confirmed(EVENTS)).toMatchObject([{ polled_at: new Date(T2) }]);
  });
});

describe("the versions of a row", () => {
  const stamps = async (table: string) =>
    (
      await sql.unsafe(`SELECT publication_version::int AS changed, selection_version::int AS selected,
        deadline_version::int AS deadline FROM conditions.${table}`)
    )[0];
  const until = (draft: Rec, expiresAt: string) => ({
    ...draft,
    freshness: { ...(draft["freshness"] as Rec), expiresAt },
  });

  it("tell a change from a moved place and from a deadline that was only extended", async () => {
    const write = (draft: Rec) => writeSnapshot(sql, EVENTS, { situations: [draft] }, ctx(T2));
    const first = "2026-10-01T12:00:00.000Z";
    await write(until(incident("a"), first));
    expect(await stamps("situation")).toEqual({ changed: 1, selected: 1, deadline: 1 });
    await write(until(incident("a"), "2026-10-01T13:00:00.000Z"));
    expect(await stamps("situation")).toEqual({ changed: 1, selected: 1, deadline: 2 });
    await write(until(incident("a"), "2026-10-01T11:00:00.000Z"));
    expect(await stamps("situation")).toEqual({ changed: 3, selected: 1, deadline: 3 });
    await write(until(incident("a", { certainty: "possible" }), first));
    expect(await stamps("situation")).toEqual({ changed: 4, selected: 1, deadline: 3 });
    await write(until(incident("a", { certainty: "possible", ...at(5, 52) }), first));
    expect(await stamps("situation")).toEqual({ changed: 5, selected: 5, deadline: 3 });
    // A deadline is no event; a change is.
    expect((await eventsOf(EVENTS)).map((e) => e.version)).toEqual([1, 4, 5]);
  });

  it("move with a reading and leave its update on the page, no index touched", async () => {
    const one = postgres(db.url, { max: 1, onnotice: () => {} });
    const updates = async () => {
      await one`SELECT pg_stat_force_next_flush()`;
      const [row] = await one`SELECT n_tup_upd::int AS all, n_tup_hot_upd::int AS hot
        FROM pg_stat_user_tables WHERE relid = 'conditions.observation_latest'::regclass`;
      return row as { all: number; hot: number };
    };
    try {
      await writeSnapshot(one, FLOW, { observations: [speed(80)] }, ctx());
      const before = await updates();
      for (let i = 1; i <= 5; i++) {
        const instant = `2026-10-01T10:0${i}:00.000Z`;
        await writeSnapshot(one, FLOW, { observations: [speed(80 - i, instant)] }, ctx(instant));
      }
      const after = await updates();
      expect({ all: after.all - before.all, hot: after.hot - before.hot }).toEqual({
        all: 5,
        hot: 5,
      });
    } finally {
      await one.end();
    }
    expect(await stamps("observation_latest")).toEqual({ changed: 6, selected: 1, deadline: 1 });
    const indexed = await sql`
      SELECT a.attname FROM pg_index i JOIN pg_attribute a
        ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
       WHERE i.indrelid = ANY(ARRAY['conditions.observation_latest', 'conditions.situation',
         'conditions.feature', 'conditions.offer']::regclass[]) AND a.attname LIKE '%\\_version'`;
    expect(indexed).toEqual([]);
  });
});
