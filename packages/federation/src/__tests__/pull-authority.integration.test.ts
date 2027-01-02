import { releaseHold, sealInstanceId } from "@openconditions/core/server";
import { sealRecord } from "@openconditions/model";
import {
  eraseRecord,
  publishSources,
  reconcileFederation,
  rollupObservations,
  syncEventPublication,
  syncSources,
  tombstoneRecords,
  writeSnapshot,
} from "@openconditions/storage";
import { createTestDatabase, setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { MESSAGE_MAX_BYTES, type Selection } from "../contract/index.js";
import { ensureJournalEpoch, type JournalIdentity, readOutbox } from "../index.js";
import { blockPeer } from "../peer-blocklist.js";
import { readCurrentPage, readProducts, requestGrants } from "../publish/index.js";
import {
  reclaimReceived,
  suspectedOverlaps,
  switchAuthority,
  takeGrants,
} from "../receive/index.js";
import {
  A,
  B,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  expected,
  FIRST_VERSION,
  FLOW,
  type Instance,
  PARKING,
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  registry,
  shown,
  site,
  source,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

type Rec = Record<string, unknown>;

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let a: Instance;
let b: Instance;
let c: Instance;
let exchange: Exchange;

const AMSTERDAM: [number, number, number, number] = [4.7, 52.2, 5.1, 52.5];
const SPEEDS: Selection = {
  source: FLOW,
  coverage: { observation: "current" },
  properties: ["traffic.speed"],
};
const CLOSURES: Selection = { source: EVENTS, coverage: { situation: "current" } };
const HISTORY: Selection = { source: EVENTS, coverage: { situation: "events" } };
const id = (local: string) => `oc:situation:${EVENTS}:${local}`;

const count = async ({ sql }: Instance, table: string, where = "true") => {
  const [row] = await sql.unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM conditions.${table} WHERE ${where}`,
  );
  return row?.n ?? 0;
};

const end = (at: Instance, local: string, reason: string) =>
  publishSources(at.sql, [EVENTS], (publication) =>
    tombstoneRecords(publication, EVENTS, "situation", [id(local)], reason, {
      registry,
      now: clock.now,
    }),
  );

/** What makes a closure of the fixtures another kind of situation. */
const roadworks: Rec = {
  kind: "roadworks",
  type: "works",
  planned: true,
  details: { kind: "roadworks", v: 1 },
};

const told = async (instance: Instance) =>
  (
    await instance.sql<
      { operation: string; record_id: string; revision: number; headline: string | null }[]
    >`
      SELECT operation, record_id, revision, record #>> '{headline,0,text}' AS headline
        FROM conditions.peer_event ORDER BY grant_ref, version, ordinal`
  ).map((e) => [e.operation, e.record_id.split(":").at(-1), e.revision]);

beforeAll(async () => {
  a = await startInstance(A, clock, { isolatedJournal: true });
  b = await startInstance(B, clock);
  c = await startInstance("c.example.org", clock);
}, 120_000);

afterAll(async () => {
  for (const instance of [a, b, c]) await instance?.db.close();
});

beforeEach(async () => {
  clock.now = START;
  await Promise.all([a, b, c].map(clear));
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
});

describe("ordered events", () => {
  it("tells a closure and its cancellation in order after an outage, and reopens nothing", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("before", clock.now)] });
    await exchange.ask([HISTORY]);
    await exchange.round();
    clock.advance(3600);
    await poll(a, EVENTS, clock.now, {
      situations: [closure("before", clock.now), closure("road", clock.now)],
    });
    clock.advance(3600);
    await poll(a, EVENTS, clock.now, { situations: [closure("before", clock.now)] });
    await exchange.round();
    expect(await told(b)).toEqual([
      ["create", "before", 1],
      ["create", "road", 1],
      ["delete", "road", 2],
    ]);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("before")]);
    expect(await count(b, "peer_event_gap")).toBe(0);
    // Read again, the same events are the same rows.
    await exchange.events(EVENTS);
    expect(await count(b, "peer_event")).toBe(3);
  });

  it("orders two writers by their commits, whichever took its transaction id first", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("x", clock.now)] });
    await exchange.ask([HISTORY]);
    await exchange.round();
    const change = (text: string) =>
      writeSnapshot(
        a.sql,
        EVENTS,
        { situations: [closure("x", clock.now, { headline: [{ lang: "en", text }] })] },
        { registry, instanceId: A, now: clock.now, complete: false },
      );
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let started = () => {};
    const early = new Promise<void>((resolve) => {
      started = resolve;
    });
    const first = a.sql.begin(async (tx) => {
      await tx`SELECT pg_current_xact_id()`;
      started();
      await held;
      const { openSourcePublication, writeSnapshotIn } = await import("@openconditions/storage");
      const publication = await openSourcePublication(tx, [EVENTS]);
      await writeSnapshotIn(
        publication,
        EVENTS,
        { situations: [closure("x", clock.now, { headline: [{ lang: "en", text: "third" }] })] },
        { registry, instanceId: A, now: clock.now, complete: false },
      );
    });
    await early;
    await change("second");
    release();
    await first;
    await exchange.round();
    const rows = await b.sql<{ text: string }[]>`
      SELECT record #>> '{headline,0,text}' AS text FROM conditions.peer_event ORDER BY version, ordinal`;
    expect(rows.map((r) => r.text)).toEqual(["x", "second", "third"]);
  });

  it("tells a filtered reader that a record left, not where to, nor what became of it there", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("m", clock.now)] });
    await exchange.ask([{ ...HISTORY, area: AMSTERDAM }]);
    await exchange.round();
    clock.advance(60);
    const away = { lon: 6.5, lat: 51 };
    await poll(a, EVENTS, clock.now, { situations: [closure("m", clock.now, away)] });
    clock.advance(60);
    await poll(a, EVENTS, clock.now, {
      situations: [closure("m", clock.now, away), closure("elsewhere", clock.now, away)],
    });
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [closure("elsewhere", clock.now, away)] });
    const pages = await exchange.events(EVENTS);
    expect(JSON.stringify(pages)).not.toContain("elsewhere");
    expect(JSON.stringify(pages)).not.toMatch(/[[,]6\.5,/);
    expect(await told(b)).toEqual([
      ["create", "m", 1],
      ["exit", "m", 2],
    ]);
    // A reader of the whole source is told all of it.
    const whole = new Exchange(
      publisherOf(a, clock, { "c.example.org": {} }),
      receiverOf(c, clock),
    );
    await whole.ask([HISTORY]);
    await whole.events(EVENTS);
    expect(await told(c)).toEqual([
      ["create", "m", 1],
      ["update", "m", 2],
      ["create", "elsewhere", 1],
      ["delete", "m", 3],
    ]);
  });

  it("tells a reader of one kind that a record became another, and came back", async () => {
    const as = (over: Rec = {}) =>
      poll(a, EVENTS, clock.now, { situations: [closure("one", clock.now, over)] });
    await as();
    await exchange.ask([{ ...HISTORY, kinds: ["incident"] }]);
    await exchange.round();
    clock.advance(60);
    await as(roadworks);
    await exchange.round();
    expect(await told(b)).toEqual([
      ["create", "one", 1],
      ["exit", "one", 2],
    ]);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    clock.advance(60);
    await as();
    await exchange.round();
    expect((await told(b)).at(-1)).toEqual(["create", "one", 3]);
    expect(await count(b, "peer_event_gap")).toBe(0);
  });

  it("says where events are missing, even once all of them have aged out", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("old", clock.now)] });
    await exchange.ask([HISTORY]);
    clock.advance(60);
    await end(a, "old", "withdrawn");
    await a.sql`DELETE FROM conditions.federation_outbox`;
    await a.sql`UPDATE conditions.source_publication SET event_floor = version`;
    await exchange.walk(EVENTS);
    const [page] = await exchange.events(EVENTS);
    expect(page?.gaps).toEqual([
      {
        reason: "retention",
        after: { version: 0, ordinal: 0 },
        through: { version: FIRST_VERSION + 1, ordinal: 2147483647 },
      },
    ]);
    expect(await count(b, "peer_event_gap", "reason = 'retention'")).toBe(1);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });

  it("does not read what it cannot send: a page of large records stops at its own size", async () => {
    const big = "x".repeat(40_000);
    await poll(a, EVENTS, clock.now, {
      situations: Array.from({ length: 60 }, (_, i) =>
        closure(`b${i}`, clock.now, { headline: [{ lang: "en", text: big }] }),
      ),
    });
    await exchange.ask([HISTORY]);
    const pages = await exchange.events(EVENTS);
    expect(pages.length).toBeGreaterThan(1);
    for (const page of pages) expect(JSON.stringify(page).length).toBeLessThan(1_000_000);
    expect(await count(b, "peer_event")).toBe(60);
  });
});

describe("erasure", () => {
  it("reaches a holder ahead of its history, takes the record's events with it and outlasts a restored publisher", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: [closure("gone", clock.now), closure("kept", clock.now)],
    });
    await exchange.ask([HISTORY]);
    await exchange.round();
    expect(await count(b, "peer_event")).toBe(2);
    const backup = await a.sql`SELECT * FROM conditions.situation ORDER BY id`;
    clock.advance(60);
    await end(a, "gone", "rights_revoked");
    const { due } = await exchange.check();
    expect(due[0]).toMatchObject({ controls: true });
    await exchange.controls();
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("kept")]);
    expect(await count(b, "peer_record", `record_id = '${id("gone")}'`)).toBe(0);
    expect(await count(b, "peer_event", `record_id = '${id("gone")}'`)).toBe(0);
    // Told once.
    expect((await exchange.check()).due.some((d) => d.controls)).toBe(false);

    // The publisher comes back from an older copy, under another epoch, and publishes it again.
    await a.sql`UPDATE conditions.situation SET tombstone_reason = NULL, tombstoned_at = NULL,
      record = ${a.sql.json(backup.find((r) => r["id"] === id("gone"))?.["record"] as never)},
      geom = (SELECT geom FROM conditions.situation WHERE id = ${id("kept")})
      WHERE id = ${id("gone")}`;
    await a.sql`DELETE FROM conditions.federation_journal`;
    await ensureJournalEpoch(a.sql, { now: clock.now });
    const stale = await exchange.check();
    expect(stale.answer.results[0]).toMatchObject({ status: "stale", reason: "epoch" });
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect(await exchange.ask([HISTORY])).toMatchObject([{ status: "replaced" }]);
    await exchange.walk(EVENTS);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("kept")]);
  });

  it("reaches a holder whose place lies ahead of a publisher that was rolled back in place", async () => {
    const publisher = await startInstance(A, clock);
    onTestFinished(() => publisher.db.close());
    await publishCatalogue(publisher);
    await poll(publisher, EVENTS, clock.now, {
      situations: [closure("gone", clock.now), closure("kept", clock.now)],
    });
    await sealInstanceId(publisher.sql, A);
    const was = await ensureJournalEpoch(publisher.sql, { now: clock.now });
    const [place] = await publisher.sql<JournalIdentity[]>`
      SELECT database_oid::text AS "databaseOid", system_identifier::text AS "systemIdentifier"
        FROM conditions.federation_journal`;
    const snapshot = await createTestDatabase({ copyOf: publisher.db });
    onTestFinished(() => snapshot.close());
    // What its holder reads of it afterwards is further than the snapshot got.
    const before = new Exchange(publisherOf(publisher, clock), receiverOf(b, clock));
    await before.ask([HISTORY]);
    for (let i = 0; i < 3; i++) {
      clock.advance(60);
      await poll(
        publisher,
        EVENTS,
        clock.now,
        { situations: [closure(`later${i}`, clock.now)] },
        { complete: false },
      );
      await before.round();
    }
    expect((await shown(b, "situation", clock.now)).has(id("gone"))).toBe(true);

    clock.advance(60);
    await snapshot.sql`SELECT conditions.after_restore('snapshot', now())`;
    await snapshot.sql`UPDATE conditions.instance_recovery SET restored_at = ${clock.now}`;
    await snapshot.sql.begin((tx) => releaseHold(tx));
    const rolledBack = { ...publisher, sql: snapshot.sql };
    const now = await ensureJournalEpoch(snapshot.sql, { now: clock.now, identity: place! });
    expect(now.epoch).not.toBe(was.epoch);
    await eraseRecord(
      rolledBack.sql,
      { class: "situation", id: id("gone") },
      { registry, instanceId: A, now: clock.now },
    );
    const again = new Exchange(publisherOf(rolledBack, clock), receiverOf(b, clock));
    await again.round();
    // Nothing of the former history is shown, and what holds in the new one is read from its start.
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    clock.advance(60);
    await poll(rolledBack, EVENTS, clock.now, {
      situations: [closure("gone", clock.now), closure("kept", clock.now)],
    });
    await again.ask([HISTORY]);
    await again.round();
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("kept")]);
  });

  it("names no record, and reaches whoever holds one however it came to them", async () => {
    const box = { lon: 6.5, lat: 51 };
    await poll(a, EVENTS, clock.now, {
      situations: [
        closure("stays", clock.now),
        closure("never", clock.now, box),
        closure("was", clock.now),
      ],
    });
    await exchange.ask([{ ...HISTORY, area: AMSTERDAM }]);
    await exchange.round();
    clock.advance(60);
    await poll(a, EVENTS, clock.now, {
      situations: [
        closure("stays", clock.now),
        closure("never", clock.now, box),
        closure("was", clock.now, box),
      ],
    });
    await exchange.round();
    await end(a, "never", "rights_revoked");
    // It had moved away, and was erased there: its events here still go.
    await end(a, "was", "rights_revoked");
    const pages = (await exchange.controls()).map((read) => read.page);
    expect(pages.flatMap((page) => page.controls)).toHaveLength(2);
    expect(JSON.stringify(pages)).not.toMatch(/never|was|oc:/);
    expect((await told(b)).map(([, local]) => local)).toEqual(["stays"]);
    // Nobody can have either any more, so a later holder learns of neither.
    const late = new Exchange(publisherOf(a, clock, { "c.example.org": {} }), receiverOf(c, clock));
    await late.ask([HISTORY]);
    expect(JSON.stringify(await late.events(EVENTS))).not.toMatch(/never|was/);
  });

  it("reaches a holder of a class that has no events, after the record moved away", async () => {
    const SITES: Selection = {
      source: FLOW,
      coverage: { feature: "current" },
      area: AMSTERDAM,
    };
    const sites = (...features: Rec[]) => poll(a, FLOW, clock.now, { features });
    await sites(site("moves", clock.now), site("stays", clock.now));
    await exchange.ask([SITES]);
    await exchange.round();
    expect((await shown(b, "feature", clock.now)).size).toBe(2);
    clock.advance(60);
    await sites(site("moves", clock.now, 6.5, 51), site("stays", clock.now));
    await publishSources(a.sql, [FLOW], (publication) =>
      tombstoneRecords(
        publication,
        FLOW,
        "feature",
        [`oc:feature:${FLOW}:moves`],
        "rights_revoked",
        {
          registry,
          now: clock.now,
        },
      ),
    );
    // Before its next walk, which would not have stated it again either.
    await exchange.check();
    await exchange.controls();
    expect([...(await shown(b, "feature", clock.now)).keys()]).toEqual([
      `oc:feature:${FLOW}:stays`,
    ]);
    expect(await count(b, "peer_record", "record::text LIKE '%moves%'")).toBe(0);
    // And nobody reads of it in the public journal, which never told of a site.
    const outbox = await readOutbox(a.sql, { now: clock.now });
    expect(JSON.stringify(outbox)).not.toMatch(/moves|erase/);
  });

  it("names a record erased after it had become of a kind its holder does not follow", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("was", clock.now)] });
    await exchange.ask([{ ...HISTORY, kinds: ["incident"] }]);
    await exchange.round();
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [closure("was", clock.now, roadworks)] });
    await exchange.round();
    await end(a, "was", "rights_revoked");
    expect((await exchange.check()).answer.results[0]?.controls).toBe(true);
    await exchange.controls();
    expect(await count(b, "peer_event")).toBe(0);
  });

  it("says nothing of what was erased before a grant was first made, and all of it since", async () => {
    const all = () => ({
      situations: ["old", "mid", "late"].map((local) => closure(local, clock.now)),
    });
    await poll(a, EVENTS, clock.now, all());
    await end(a, "old", "rights_revoked");
    await exchange.ask([HISTORY]);
    expect((await exchange.check()).answer.results[0]?.controls).toBe(false);
    const [first] = await exchange.controls();
    expect(first?.page.controls).toEqual([]);
    await exchange.round();

    // Its holder is away until the grant lapsed, and asks for it again: it is told what it missed.
    clock.advance(86_400);
    await end(a, "mid", "rights_revoked");
    clock.advance(9 * 86_400);
    await end(a, "late", "rights_revoked");
    const before = await exchange.grant(EVENTS);
    await exchange.ask([HISTORY]);
    const renewed = await exchange.grant(EVENTS);
    expect(renewed.ref).toBe(before.ref);
    expect(renewed.generation).toBeGreaterThan(before.generation);
    expect((await exchange.check()).answer.results[0]?.controls).toBe(true);
    const [again] = await exchange.controls();
    expect(again?.page.controls).toHaveLength(2);
    expect(await count(b, "peer_event")).toBe(0);
  });

  it("says nothing of what a new history erased before the grant was made in it", async () => {
    const all = () => ({
      situations: ["old", "mid"].map((local) => closure(local, clock.now)),
    });
    await poll(a, EVENTS, clock.now, all());
    await exchange.ask([HISTORY]);
    await exchange.round();

    clock.advance(60);
    await a.sql`DELETE FROM conditions.federation_journal`;
    await ensureJournalEpoch(a.sql, { now: clock.now });
    await poll(a, EVENTS, clock.now, all());
    await end(a, "old", "rights_revoked");
    await exchange.check();
    expect(await exchange.ask([HISTORY])).toMatchObject([{ status: "replaced" }]);
    expect((await exchange.check()).answer.results[0]?.controls).toBe(false);
    expect((await exchange.controls())[0]?.page.controls).toEqual([]);

    await exchange.round();
    await end(a, "mid", "rights_revoked");
    expect((await exchange.controls())[0]?.page.controls).toHaveLength(1);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });

  it("over two pages and versions that gain a digit, leaves none out", async () => {
    const locals = Array.from({ length: 207 }, (_, i) => `r${i}`);
    await poll(a, EVENTS, clock.now, {
      situations: locals.map((local) => closure(local, clock.now)),
    });
    await exchange.ask([HISTORY]);
    await exchange.round();
    expect(await count(b, "peer_event")).toBe(207);
    // Seven at a version each, then all that are left at one.
    for (const local of locals.slice(0, 7)) await end(a, local, "rights_revoked");
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(
        publication,
        EVENTS,
        "situation",
        locals.slice(7).map(id),
        "rights_revoked",
        {
          registry,
          now: clock.now,
        },
      ),
    );
    expect((await exchange.controls())[0]?.page.more).toBe(true);
    expect((await exchange.controls())[0]?.page.more).toBe(false);
    expect((await exchange.check()).answer.results[0]?.controls).toBe(false);
    for (const table of ["peer_event", "peer_record", "peer_member"]) {
      expect(await count(b, table), table).toBe(0);
    }
  });

  it("is void with the history it was told in: what was read under that one is deleted and read anew", async () => {
    const both = () => ({
      situations: [closure("erased", clock.now), closure("stays", clock.now)],
    });
    await poll(a, EVENTS, clock.now, both());
    await exchange.ask([HISTORY]);
    await exchange.round();
    const page = await exchange.fetchPage(EVENTS);
    expect(await count(b, "peer_event", `record_id = '${id("erased")}'`)).toBe(1);
    // The publisher comes back from a copy made before it gave the grant, and erases again what it had.
    clock.advance(600);
    await a.sql`DELETE FROM conditions.federation_grant`;
    const replaced = { databaseOid: "1", systemIdentifier: "1" };
    expect(await ensureJournalEpoch(a.sql, { now: clock.now, identity: replaced })).toMatchObject({
      started: true,
    });
    await end(a, "erased", "rights_revoked");

    expect((await exchange.check()).answer.results[0]).toMatchObject({ reason: "unknown" });
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    // A page of the former history that arrives now is nobody's.
    if (!page.answer.ok) throw new Error("refused");
    expect(await exchange.land(page.held, page.request, page.answer.value)).toEqual({
      status: "stale",
    });
    await reclaimReceived(b.sql, { now: clock.now });
    for (const table of ["peer_event", "peer_record", "peer_member"]) {
      expect(await count(b, table), table).toBe(0);
    }
    expect(await exchange.ask([HISTORY])).toMatchObject([{ status: "taken" }]);
    await exchange.round();
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("stays")]);
  });

  it("applies a closed grant's erasure only to its own origin, even for the same ids", async () => {
    await publishCatalogue(c);
    for (const instance of [a, c]) {
      await poll(instance, EVENTS, clock.now, { situations: [closure("same", clock.now)] });
    }
    await exchange.ask([HISTORY]);
    await exchange.round();
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: c.id, by: "test", now: clock.now });
    const other = new Exchange(publisherOf(c, clock), receiverOf(b, clock));
    await other.ask([HISTORY]);
    await other.round();
    expect((await exchange.grants(true))[0]?.state).toBe("closed");
    clock.advance(5);
    await end(a, "same", "rights_revoked");
    await exchange.controls();
    expect(
      await b.sql`SELECT origin FROM conditions.peer_record WHERE record_id=${id("same")}`,
    ).toMatchObject([{ origin: c.id }]);
    expect(
      await b.sql`SELECT g.origin FROM conditions.peer_event e JOIN conditions.peer_grant g ON g.ref=e.grant_ref WHERE e.record_id=${id("same")}`,
    ).toMatchObject([{ origin: c.id }]);
    expect((await shown(b, "situation", clock.now)).has(id("same"))).toBe(true);
  });

  it("still reaches a grant that ended", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("late", clock.now)] });
    await exchange.ask([HISTORY]);
    await exchange.round();
    await exchange.ask([]);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect(await count(b, "peer_event")).toBe(1);
    clock.advance(60);
    await end(a, "late", "rights_revoked");
    await exchange.round();
    expect(await count(b, "peer_event")).toBe(0);
  });
});

describe("the grant", () => {
  it("refuses what cannot be promised, by name", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await poll(
      a,
      FLOW,
      clock.now,
      { observations: [speed("s1", 50, clock.now)] },
      { complete: false },
    );
    const outcomes = await exchange.ask([
      { ...SPEEDS, coverage: { observation: "every_value" } },
      { ...SPEEDS, coverage: { observation: "events" } },
      { ...SPEEDS, uses: ["routing"] },
      { source: EVENTS, coverage: { situation: "events", offer: "events" } },
      { ...CLOSURES, source: "fr-unknown" },
    ]);
    expect(outcomes.map((o) => (o.status === "refused" ? o.reason : o.status))).toEqual([
      "guarantee_unsupported",
      "guarantee_unsupported",
      "use_unsupported",
      "events_not_journalled",
      "unknown_source",
    ]);
  });

  it("gives the events of the sources its operator chose, and of no other of the class", async () => {
    await syncEventPublication(a.sql, [
      { recordClass: "situation", sourceId: EVENTS },
      { recordClass: "feature", sourceId: PARKING },
    ]);
    await poll(a, EVENTS, clock.now, { situations: [closure("x", clock.now)] });
    await poll(a, FLOW, clock.now, { features: [site("s1", clock.now)] }, { complete: false });
    const outcomes = await exchange.ask([
      HISTORY,
      { source: FLOW, coverage: { feature: "events" } },
      { source: FLOW, coverage: { feature: "current" } },
    ]);
    expect(outcomes.map((o) => (o.status === "refused" ? o.reason : o.status))).toEqual([
      "taken",
      "events_not_journalled",
      "taken",
    ]);
    // What was not chosen is journalled for nobody, the public journal included.
    const journalled = await a.sql`SELECT DISTINCT source_id FROM conditions.federation_outbox`;
    expect(journalled).toEqual([{ source_id: EVENTS }]);
    const { products } = await readProducts(exchange.publisher, B, undefined);
    expect(products.map((p) => [p.source, p.events])).toEqual([
      [PARKING, []],
      [EVENTS, ["situation"]],
      [FLOW, []],
    ]);
  });

  it("gives as many as one request may ask for, in one answer either side accepts", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("x", clock.now)] });
    const selections = (count: number, kinds: string[]): Selection[] =>
      Array.from({ length: count }, (_, i) => ({
        ...CLOSURES,
        kinds,
        area: [i / 10, 50, i / 10 + 5, 54],
      }));
    const taken = await exchange.ask(selections(500, ["incident", "roadworks"]));
    expect(taken.filter((outcome) => outcome.status === "taken")).toHaveLength(500);
    await expect(exchange.ask(selections(501, ["incident"]))).rejects.toThrow();
  });

  it("fits the 500 sources with the longest names and terms in one request and one answer", async () => {
    const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
    const names = Array.from(
      { length: 500 },
      (_, i) => `${String(i).padStart(3, "0")}-${"n".repeat(196)}`,
    );
    await syncSources(
      a.sql,
      names.map((name) =>
        source(name, {
          product: "p".repeat(100),
          operator: "ö".repeat(250),
          attribution: "a".repeat(6000),
        }),
      ) as never,
    );
    await a.sql`
      INSERT INTO conditions.source_publication (source_id, version)
      SELECT id, 1 FROM conditions.source WHERE active ON CONFLICT DO NOTHING`;
    const kinds = Array.from({ length: 140 }, (_, i) => `kind-${String(i).padStart(18, "0")}`);
    const outcomes = await exchange.ask(
      names.map((name) => ({ source: name, coverage: { situation: "current" }, kinds })),
    );
    expect(new Set(outcomes.map((o) => o.status))).toEqual(new Set(["taken"]));
    const said = exchange.said.at(-1);
    // More than the one limit there was for every message, and within the one there is for each.
    expect(bytes(said?.request)).toBeGreaterThan(1_048_576);
    expect(bytes(said?.request)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES.GrantsRequest);
    expect(bytes(said?.answer)).toBeGreaterThan(1_048_576);
    expect(bytes(said?.answer)).toBeLessThanOrEqual(MESSAGE_MAX_BYTES.GrantsAnswer);
  }, 60_000);

  it("lets nothing stand longer than a grant may last, whatever its peer states", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("x", clock.now)] });
    const far = new Date(Date.parse(clock.now) + 400 * 86_400_000).toISOString();
    const ask = async () => {
      const answer = await requestGrants(exchange.publisher, B, [CLOSURES]);
      for (const result of answer.results) if ("granted" in result) result.granted.expiresAt = far;
      return takeGrants(exchange.receiver, A, [{ selection: CLOSURES }], answer);
    };
    await ask();
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok || answer.value.evidence === null) throw new Error("not read at once");
    Object.assign(answer.value.evidence, {
      readingsUntil: far,
      offersUntil: far,
      recordsUntil: far,
    });
    await exchange.land(held, request, answer.value);
    const days = async () => {
      const [grant] = await b.sql<{ until: Date }[]>`
        SELECT expires_at AS until FROM conditions.peer_grant`;
      return (grant!.until.getTime() - Date.parse(clock.now)) / 86_400_000;
    };
    expect(await days()).toBe(7);
    // Every answer counts anew, and the last one is the last word.
    clock.advance(86_400);
    await ask();
    expect(await days()).toBe(7);
  });

  it("does nothing when asked again for the same, and starts over under changed rights", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await exchange.ask([CLOSURES]);
    await exchange.walk(EVENTS);
    const rows = () => b.sql`SELECT xmin::text, * FROM conditions.peer_grant`;
    const own = () => a.sql`SELECT xmin::text, * FROM conditions.federation_grant`;
    const bodies = () =>
      b.sql`SELECT projection FROM conditions.peer_record WHERE source_id = ${EVENTS}`;
    const original = await bodies();
    expect(original).toHaveLength(1);
    const before = [await rows(), await own()];
    expect(await exchange.ask([CLOSURES])).toMatchObject([{ status: "held" }]);
    expect([await rows(), await own()]).toEqual(before);

    const lost = await exchange.fetchPage(EVENTS);
    await publishCatalogue(a, { [EVENTS]: { license: "CC-BY-4.0" } });
    expect(await exchange.ask([CLOSURES])).toMatchObject([{ status: "replaced" }]);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    // The answer asked for under the old grant arrives now.
    if (!lost.answer.ok) throw new Error("refused");
    expect(await exchange.land(lost.held, lost.request, lost.answer.value)).toEqual({
      status: "stale",
    });
    const walked = await exchange.walk(EVENTS);
    // A changed licence changes the signed projection even at the same row
    // version. Replace the old body once and release its last membership.
    expect(walked.written).toBe(1);
    const replacement = await bodies();
    expect(replacement).toHaveLength(1);
    expect(replacement).not.toEqual(original);
    expect((await exchange.walk(EVENTS)).written).toBe(0);
    expect(await bodies()).toEqual(replacement);
    expect((await shown(b, "situation", clock.now)).size).toBe(1);
  });

  it("withholds a page whose source was restricted while it was made, and hides what was received", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await exchange.ask([HISTORY]);
    await exchange.round();
    expect(await count(b, "peer_event")).toBe(1);
    // The clock is read inside the page's snapshot: the restriction commits after it was
    // taken, and before the page, once made, is let go.
    const racing = publisherOf(a, clock);
    let raced: Promise<unknown> | undefined;
    const begin = async (...args: Parameters<typeof a.sql.begin>) => {
      const made = await a.sql.begin(...args);
      await raced;
      return made;
    };
    const slow = new Exchange(
      {
        ...racing,
        sql: new Proxy(racing.sql, {
          get: (sql, name) => (name === "begin" ? begin : Reflect.get(sql, name)),
        }),
        now: () => {
          raced ??= setPermissions(a.sql, EVENTS, { redistribute: "no" });
          return clock.now;
        },
      },
      receiverOf(b, clock),
    );
    const [one, two] = await Promise.all([slow.fetchPage(EVENTS), exchange.fetchPage(EVENTS)]);
    // Whichever snapshot each request read, neither is answered with data once the restriction stands.
    expect(one.answer).toMatchObject({
      ok: false,
      refusal: { status: "ended", reason: "withdrawn" },
    });
    if (two.answer.ok) {
      // The first refusal may have ended the grant here, so the publisher is asked as it was before.
      expect(await readCurrentPage(exchange.publisher, B, two.request)).toMatchObject({
        ok: false,
      });
    }
    await exchange.round();
    expect(await exchange.grants()).toEqual([]);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    await reclaimReceived(b.sql, { now: clock.now });
    for (const table of ["peer_member", "peer_record", "peer_event"]) {
      expect(await count(b, table)).toBe(0);
    }
  });

  it("shares one body between overlapping grants, each with its own members", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: [closure("in", clock.now), closure("out", clock.now, { lon: 6.5, lat: 51 })],
    });
    const area = { ...CLOSURES, area: AMSTERDAM };
    await exchange.ask([CLOSURES, area]);
    const [whole, part] = await exchange.grants();
    for (const grant of [whole, part]) {
      if (grant === undefined) throw new Error("a grant is missing");
      const only = new Exchange(exchange.publisher, exchange.receiver);
      only.grant = async () => (await exchange.grants()).find((g) => g.ref === grant.ref) ?? grant;
      await only.walk(EVENTS);
    }
    expect(await count(b, "peer_record")).toBe(2);
    expect(await count(b, "peer_member")).toBe(3);
    // The wider grant goes: what the narrower holds stays.
    await exchange.ask([area]);
    await reclaimReceived(b.sql, { now: clock.now });
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("in")]);
    expect(await count(b, "peer_record")).toBe(1);
  });

  it.each(
    [CLOSURES, SPEEDS].flatMap((selection) =>
      ["renewal", "whole"].flatMap((first) =>
        ["display", "alerts"].map((keep) => ({ selection, source: selection.source, first, keep })),
      ),
    ),
  )(
    "keeps the $keep deadline for $source after $first lands first",
    async ({ selection, first, keep }) => {
      const readings = selection.source === FLOW;
      const publish = async (expiresAt: string) => {
        const freshness = { fetchedAt: START, expiresAt };
        await poll(
          a,
          selection.source,
          clock.now,
          readings
            ? { observations: [{ ...speed("one", 30, START), freshness }] }
            : { situations: [closure("one", START, { expiresAt })] },
        );
      };
      const until = async (use: string) => {
        const rows = readings
          ? await b.sql`SELECT expires_at FROM conditions.peer_readings(${clock.now},${use})`
          : await b.sql`SELECT expires_at FROM conditions.peer_records(${clock.now},${use})`;
        return rows.map((row) => row["expires_at"].toISOString());
      };
      const old = "2026-10-01T10:03:00.000Z";
      const extended = "2026-10-01T10:05:00.000Z";
      await publish(old);
      await exchange.ask([selection]);
      await exchange.walk(selection.source);
      clock.advance(120);
      await publish(extended);
      const alerts: Selection = { ...selection, uses: ["alerts"] };
      const other = new Exchange(exchange.publisher, exchange.receiver);
      other.grant = async () =>
        (await exchange.grants()).find((g) => g.selection.uses?.includes("alerts"))!;
      const renew = async () => {
        const { pages } = await exchange.walk(selection.source);
        expect(pages[0]?.intervals[0]?.renewals).toHaveLength(1);
        expect(await until("display")).toEqual([extended]);
      };
      if (first === "renewal") await renew();
      await exchange.ask([selection, alerts]);
      await other.walk(selection.source);
      expect(await until("display")).toEqual([first === "renewal" ? extended : old]);
      expect(await until("alerts")).toEqual([extended]);
      if (first === "whole") await renew();
      expect((await exchange.check()).due).toEqual([]);
      expect((await exchange.grants()).map((g) => g.deadline_at?.toISOString())).toEqual([
        extended,
        extended,
      ]);
      const physical = readings ? "peer_reading" : "peer_record";
      expect(await count(b, physical)).toBe(1);
      expect(await count(b, "peer_member")).toBe(2);
      await exchange.ask([keep === "display" ? selection : alerts]);
      await reclaimReceived(b.sql, { now: clock.now });
      clock.advance(61);
      expect(await count(b, physical)).toBe(1);
      expect(await count(b, "peer_member")).toBe(1);
      expect(await until(keep)).toEqual([extended]);
      expect(await until(keep === "display" ? "alerts" : "display")).toEqual([]);
      clock.now = extended;
      expect(await until(keep)).toEqual([]);
    },
  );

  it.each([HISTORY, SPEEDS])(
    "never gives the display grant a moved $source body from the alerts grant",
    async (selection) => {
      const readings = selection.source === FLOW;
      const publish = async (lon: number) =>
        readings
          ? poll(a, FLOW, clock.now, { observations: [speed("one", 30, clock.now, { lon })] })
          : poll(a, EVENTS, clock.now, { situations: [closure("one", clock.now, { lon })] });
      await publish(4.9);
      const area: Selection = { ...selection, area: AMSTERDAM };
      await exchange.ask([{ ...selection, uses: ["alerts"] }, area]);
      const narrow = new Exchange(exchange.publisher, exchange.receiver);
      narrow.grant = async () => {
        const found = (await exchange.grants()).find((g) => g.selection.area);
        if (!found) throw new Error("missing narrow grant");
        return found;
      };
      const display = () => shown(b, readings ? "observation" : "situation", clock.now);
      await exchange.walk(selection.source);
      await narrow.walk(selection.source);
      expect((await display()).size).toBe(1);
      clock.advance(5);
      await publish(4.8);
      const late = await narrow.fetchPage(selection.source);
      if (!late.answer.ok) throw new Error("refused");
      clock.advance(5);
      await publish(6.5);
      await exchange.walk(selection.source);
      expect((await display()).size).toBe(0);
      await narrow.land(late.held, late.request, late.answer.value);
      expect((await display()).size).toBe(0);
      const alerts = readings
        ? await b.sql`SELECT 1 FROM conditions.peer_readings(${clock.now},'alerts')`
        : await b.sql`SELECT 1 FROM conditions.peer_situations(${clock.now},'alerts')`;
      expect(alerts).toHaveLength(1);
      await exchange.ask([area]);
      expect((await display()).size).toBe(0);
      clock.advance(5);
      await publish(4.9);
      await narrow.walk(selection.source);
      expect((await display()).size).toBe(1);
    },
  );

  it("rejects two bodies at the same version even through different grants", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("one", clock.now)] });
    await exchange.ask([CLOSURES, { ...CLOSURES, area: AMSTERDAM }]);
    const narrow = new Exchange(exchange.publisher, exchange.receiver);
    narrow.grant = async () => (await exchange.grants())[1]!;
    const early = await narrow.fetchPage(EVENTS);
    if (!early.answer.ok) throw new Error("refused");
    await poll(a, EVENTS, clock.advance(5), {
      situations: [closure("one", clock.now, { lon: 6.5 })],
    });
    await exchange.walk(EVENTS);
    const version = (await exchange.grant(EVENTS)).base_version!;
    const page = early.answer.value;
    page.intervals[0]!.items[0]!.version = version;
    page.version = version;
    expect(await narrow.land(early.held, early.request, page)).toMatchObject({
      status: "malformed",
    });
    expect((await narrow.grant(EVENTS)).base_version).toBeNull();
    await exchange.ask([{ ...CLOSURES, area: AMSTERDAM }]);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });

  it("hides everything of a peer the moment it is blocked here", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await exchange.ask([CLOSURES]);
    await exchange.walk(EVENTS);
    const page = await exchange.fetchPage(EVENTS);
    await blockPeer(b.sql, { peerId: A, createdBy: "test", now: clock.now });
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    if (!page.answer.ok) throw new Error("refused");
    expect(await exchange.land(page.held, page.request, page.answer.value)).toEqual({
      status: "stale",
    });
  });
});

describe("the choice of origin", () => {
  it("leaves this instance's own history, hourly values and readings as they are, whichever arrives first", async () => {
    const direct = async (value: number, at: string) =>
      poll(b, FLOW, at, { observations: [speed("s1", value, at)] }, { complete: false });
    const outcomes = [];
    for (const peerFirst of [false, true]) {
      await clear(b);
      await b.sql`DELETE FROM conditions.observation_rollup_hourly`;
      await b.sql`DELETE FROM conditions.observation_rollup_progress`;
      clock.now = START;
      await poll(
        a,
        FLOW,
        clock.now,
        { observations: [speed("s1", 42, clock.now)] },
        { complete: false },
      );
      const receive = async () => {
        await exchange.ask([SPEEDS]);
        await exchange.walk(FLOW);
      };
      if (peerFirst) await receive();
      await direct(80, START);
      if (!peerFirst) {
        // The operator chose the peer although this instance collects the source.
        expect(await exchange.ask([SPEEDS])).toMatchObject([
          { status: "conflict", reason: "collected_here", by: FLOW },
        ]);
        await switchAuthority(b.sql, { sourceId: FLOW, origin: A, by: "test", now: clock.now });
        await receive();
      }
      await direct(90, clock.advance(1200));
      const [latest] = await b.sql<{ reading: Rec; expires_at: Date | null; template: Rec }[]>`
        SELECT reading, expires_at, template FROM conditions.observation_latest`;
      const history = await b.sql`
        SELECT phenomenon_start, value_num, valid_until, extra FROM conditions.observation ORDER BY 1`;
      expect(history.map((h) => h["value_num"])).toEqual([80, 90]);
      expect(latest?.expires_at).toBeNull();
      expect(JSON.stringify(latest)).not.toContain(A);
      await rollupObservations(b.sql, {
        registry,
        period: "hourly",
        now: new Date(Date.parse(START) + 12 * 3_600_000),
      });
      const hours = await b.sql`
        SELECT * FROM conditions.observation_rollup_hourly ORDER BY hour_utc`;
      expect(hours).toMatchObject([{ sample_count: 2, min: 80, max: 90, mean: 85 }]);
      outcomes.push({ latest, history, hours: hours.map(({ series_id: _own, ...rest }) => rest) });
      // The peer's reading is the one shown, once, as the peer's.
      const readings = await b.sql<{ record: Rec; instance_id: string }[]>`
        SELECT record, instance_id FROM conditions.peer_readings(${clock.now})`;
      expect(readings.map((r) => (r.record["result"] as Rec)["value"])).toEqual([42]);
      expect(readings[0]?.instance_id).toBe(A);
    }
    expect(outcomes[0]).toEqual(outcomes[1]);
  });

  it("switches who is asked at once and what is shown once the new origin was read whole, and never falls back", async () => {
    await publishCatalogue(c);
    await poll(a, EVENTS, clock.now, { situations: [closure("from-a", clock.now)] });
    await poll(c, EVENTS, clock.now, { situations: [closure("from-c", clock.now)] });
    const other = new Exchange(publisherOf(c, clock), receiverOf(b, clock));
    await exchange.ask([CLOSURES]);
    await exchange.walk(EVENTS);
    expect(await other.ask([CLOSURES])).toMatchObject([
      { status: "conflict", reason: "other_origin", by: A },
    ]);
    const late = await exchange.fetchPage(EVENTS);
    await switchAuthority(b.sql, {
      sourceId: EVENTS,
      origin: "c.example.org",
      by: "test",
      now: clock.now,
    });
    const showing = async (at = clock.now) => [...(await shown(b, "situation", at)).keys()];
    expect(await showing()).toEqual([id("from-a")]);
    if (!late.answer.ok) throw new Error("refused");
    expect(await exchange.land(late.held, late.request, late.answer.value)).toEqual({
      status: "stale",
    });
    // Nothing extends it any more: without the new origin it ends with the last poll it had.
    const hour = new Date(Date.parse(clock.now) + 3_600_000).toISOString();
    expect(await showing(hour)).toEqual([]);
    await other.ask([CLOSURES]);
    expect(await showing()).toEqual([id("from-a")]);
    await other.walk(EVENTS);
    expect(await showing()).toEqual([id("from-c")]);
    expect((await exchange.grants(true)).map((g) => [g.state, g.reason])).toEqual([
      ["closed", "displaced"],
    ]);
    // C ends it. A still offers the source, and nobody asks it.
    await publishCatalogue(c, { [EVENTS]: { restricted: true } });
    await other.round();
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect(await exchange.ask([CLOSURES])).toMatchObject([
      { status: "conflict", by: "c.example.org" },
    ]);
  });

  it("keeps what a peer sent in view until this instance has collected the source itself, though it goes on asking", async () => {
    await publishCatalogue(b);
    await poll(a, EVENTS, clock.now, { situations: [closure("theirs", clock.now)] });
    await exchange.ask([CLOSURES]);
    await exchange.round();
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: null, by: "test", now: clock.now });
    expect(await exchange.ask([CLOSURES])).toMatchObject([
      { status: "conflict", reason: "collected_here" },
    ]);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("theirs")]);
    clock.advance(60);
    await poll(b, EVENTS, clock.now, { situations: [closure("ours", clock.now)] });
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect((await exchange.grants(true)).map((g) => [g.state, g.reason])).toEqual([
      ["closed", "displaced"],
    ]);
  });

  it("holds every name of a source together, and shows what may be one source under two", async () => {
    await publishCatalogue(b, {
      [FLOW]: { operator: `operator of ${EVENTS}`, product: "events" },
    });
    await b.sql`UPDATE conditions.source SET active = (id = ${FLOW})`;
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await poll(
      b,
      FLOW,
      clock.now,
      { observations: [speed("s1", 1, clock.now)] },
      { complete: false },
    );
    expect(await exchange.ask([{ selection: CLOSURES, aliases: [FLOW] }])).toMatchObject([
      { status: "conflict", reason: "collected_here", by: FLOW },
    ]);
    await exchange.ask([CLOSURES]);
    expect(await suspectedOverlaps(b.sql)).toEqual([
      { sourceId: EVENTS, origin: A, otherId: FLOW, otherOrigin: null },
    ]);
  });

  it("lets a peer's names for a source claim nothing here, and shows them as a hint", async () => {
    await publishCatalogue(b);
    await b.sql`UPDATE conditions.source SET active = (id = ${FLOW})`;
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await poll(
      b,
      FLOW,
      clock.now,
      { observations: [speed("s1", 1, clock.now)] },
      { complete: false },
    );
    // The publisher holds three of its sources for one, of which this instance collects one itself.
    await switchAuthority(a.sql, {
      sourceId: EVENTS,
      aliases: [FLOW, PARKING],
      origin: null,
      by: "test",
      now: clock.now,
    });
    expect(await exchange.ask([CLOSURES])).toMatchObject([{ status: "taken" }]);
    expect((await exchange.grant(EVENTS)).terms.aliases).toEqual([FLOW, PARKING].sort());
    const chosen = () =>
      b.sql`SELECT source_id, origin FROM conditions.source_authority ORDER BY source_id`;
    expect(await chosen()).toEqual([{ source_id: EVENTS, origin: A }]);
    expect(await suspectedOverlaps(b.sql)).toEqual([
      { sourceId: EVENTS, origin: A, otherId: FLOW, otherOrigin: null },
    ]);
    // One the peer's source is offered without is not named to it.
    const narrow = new Exchange(
      publisherOf(a, clock, { [B]: { sources: [EVENTS, FLOW] } }),
      receiverOf(b, clock),
    );
    await narrow.ask([CLOSURES]);
    expect((await exchange.grant(EVENTS)).terms.aliases).toEqual([FLOW]);
    await a.sql`UPDATE conditions.source SET license = 'LicenseRef-internal' WHERE id = ${FLOW}`;
    await exchange.ask([CLOSURES]);
    expect((await exchange.grant(EVENTS)).terms.aliases).toEqual([PARKING]);
  });

  it("claims the names its own configuration gives, and gives all of them up at the operator's word", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await exchange.ask([{ selection: CLOSURES, aliases: ["other-name"] }]);
    const chosen = () =>
      b.sql`SELECT source_id, origin FROM conditions.source_authority ORDER BY source_id`;
    expect(await chosen()).toEqual([
      { source_id: EVENTS, origin: A },
      { source_id: "other-name", origin: A },
    ]);
    const undo = { sourceId: "other-name", origin: null, by: "test", now: clock.now };
    await switchAuthority(b.sql, undo);
    expect((await chosen()).map((row) => row["origin"])).toEqual([null, null]);
    // What each instance makes for itself can be nobody's choice, so there is nothing to undo.
    for (const reserved of ["crowd", "@fused", "@fused-public"]) {
      await expect(switchAuthority(b.sql, { ...undo, aliases: [reserved] })).rejects.toThrow(
        `${reserved} is each instance's own`,
      );
      await expect(
        b.sql`INSERT INTO conditions.source_authority (source_id, logical_id, origin, chosen_at, chosen_by)
              VALUES (${reserved}, 'x', ${A}, now(), 'test')`,
      ).rejects.toMatchObject({ constraint_name: "source_authority_source_id_check" });
    }
  });

  it("passes on nothing it was given", async () => {
    await publishCatalogue(b);
    await b.sql`DELETE FROM conditions.source_publication`;
    await poll(a, EVENTS, clock.now, { situations: [closure("a1", clock.now)] });
    await exchange.ask([CLOSURES]);
    await exchange.walk(EVENTS);
    expect((await shown(b, "situation", clock.now)).size).toBe(1);
    // B is asked by a third for what it shows: it has published nothing of it.
    const relayed = new Exchange(
      publisherOf(b, clock, { "c.example.org": {} }),
      receiverOf(c, clock),
    );
    expect(await relayed.ask([CLOSURES])).toMatchObject([
      { status: "refused", reason: "not_published" },
    ]);
    // Nor does it once it stored some of its own, as long as A speaks for the source here.
    await poll(b, EVENTS, clock.now, { situations: [closure("b1", clock.now)] });
    expect(await relayed.ask([CLOSURES])).toMatchObject([
      { status: "refused", reason: "not_published" },
    ]);
    // And were B to send A's record under a grant of its own, C would not take it.
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: null, by: "test", now: clock.now });
    await reconcileFederation(b.sql);
    clock.advance(60);
    await poll(b, EVENTS, clock.now, { situations: [closure("b1", clock.now)] });
    await relayed.ask([CLOSURES]);
    const { held, request, answer } = await relayed.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const foreign = sealRecord(registry, closure("a1", clock.now), {
      instanceId: A,
      revision: 1,
      recordedAt: clock.now,
    });
    if (!foreign.ok) throw new Error("unsealed");
    const [interval] = answer.value.intervals;
    const item = interval?.items[0];
    if (item === undefined) throw new Error("no item");
    item.record = foreign.value as never;
    const landed = await relayed.land(held, request, answer.value);
    expect(landed).toMatchObject({
      status: "malformed",
      reason: expect.stringContaining(id("a1")),
    });
    expect(await expected(b, "situation", EVENTS, clock.now)).not.toEqual(
      await shown(c, "situation", clock.now),
    );
  });
});
