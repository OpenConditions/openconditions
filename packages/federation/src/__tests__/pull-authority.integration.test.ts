import { SecretsKey } from "@openconditions/core/server";
import { sealRecord } from "@openconditions/model";
import {
  publishSources,
  rollupObservations,
  tombstoneRecords,
  writeSnapshot,
} from "@openconditions/storage";
import { setPermissions, TEST_SECRETS_KEY } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { MESSAGE_MAX_BYTES, type Selection } from "../contract/index.js";
import { ensureJournalEpoch, maintainInstanceKey } from "../index.js";
import { blockPeer } from "../peer-blocklist.js";
import { requestGrants } from "../publish/index.js";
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
  a = await startInstance(A, clock);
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
    await exchange.ask([HISTORY]);
    await exchange.walk(EVENTS);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("kept")]);
  });

  it("names an erased record only to whom it was given, and has the rest repair or learns nothing", async () => {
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
    const [first] = await exchange.controls();
    expect(first?.page.controls).toEqual([]);
    // It had moved away, and was erased there: its events here still go.
    await end(a, "was", "rights_revoked");
    const [second] = await exchange.controls();
    expect(second?.page.controls).toMatchObject([{ kind: "erase", id: id("was") }]);
    expect(await count(b, "peer_event", `record_id = '${id("was")}'`)).toBe(0);
  });

  it("names a record erased after it had become of a kind its holder does not follow", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: [closure("was", clock.now), closure("always", clock.now, roadworks)],
    });
    await exchange.ask([{ ...HISTORY, kinds: ["incident"] }]);
    await exchange.round();
    clock.advance(60);
    await poll(a, EVENTS, clock.now, {
      situations: [closure("was", clock.now, roadworks), closure("always", clock.now, roadworks)],
    });
    await exchange.round();
    await end(a, "was", "rights_revoked");
    await end(a, "always", "rights_revoked");
    expect((await exchange.check()).answer.results[0]?.controls).toBe(true);
    const [read] = await exchange.controls();
    expect(read?.page.controls).toMatchObject([{ kind: "erase", id: id("was") }]);
    expect(await count(b, "peer_event", `record_id = '${id("was")}'`)).toBe(0);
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
    const before = (await exchange.grant(EVENTS)).grant_id;
    await exchange.ask([HISTORY]);
    expect((await exchange.grant(EVENTS)).grant_id).not.toBe(before);
    expect((await exchange.check()).answer.results[0]?.controls).toBe(true);
    const [again] = await exchange.controls();
    expect(again?.page.controls).toMatchObject([{ id: id("mid") }, { id: id("late") }]);
    expect(await count(b, "peer_event")).toBe(0);
  });

  it("has a peer it forgot with a restore repair what was erased again since, and names nothing", async () => {
    const both = () => ({
      situations: [closure("erased", clock.now), closure("stays", clock.now)],
    });
    await a.sql`UPDATE conditions.federation_journal SET started_at = ${clock.now}`;
    clock.advance(1);
    const key = SecretsKey.parse(TEST_SECRETS_KEY);
    await maintainInstanceKey(a.sql, key, clock.now, A);
    try {
      await poll(a, EVENTS, clock.now, both());
      await end(a, "erased", "rights_revoked");
      // In the history it began with, a first grant is told of nothing before it.
      await exchange.ask([HISTORY]);
      expect((await exchange.controls())[0]?.page.controls).toEqual([]);
      await clear(a);
      await clear(b);
      await publishCatalogue(a);

      // The grant is made after the copy the publisher later comes back from.
      await poll(a, EVENTS, clock.now, both());
      await exchange.ask([HISTORY]);
      await exchange.round();
      expect(await count(b, "peer_event", `record_id = '${id("erased")}'`)).toBe(1);
      clock.advance(3600);
      await a.sql`DELETE FROM conditions.federation_grant`;
      const replaced = { databaseOid: "1", systemIdentifier: "1" };
      expect(await ensureJournalEpoch(a.sql, { now: clock.now, identity: replaced })).toMatchObject(
        { started: true },
      );
      await end(a, "erased", "rights_revoked");

      expect((await exchange.check()).answer.results[0]).toMatchObject({ reason: "unknown" });
      expect(await exchange.ask([HISTORY])).toMatchObject([{ status: "taken" }]);
      const waiting = async () =>
        (await exchange.check()).answer.results.find((r) => r.status !== "ended")?.controls;
      expect(await waiting()).toBe(true);
      const told = (await exchange.controls(EVENTS)).map((read) => read.page);
      expect(told.flatMap((page) => page.controls)).toMatchObject([{ kind: "repair" }]);
      expect(JSON.stringify(told)).not.toContain("erased");
      expect(await count(b, "peer_event", `record_id = '${id("erased")}'`)).toBe(0);
      expect(await waiting()).toBe(false);
      await exchange.round();
      expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("stays")]);
    } finally {
      await a.sql`DELETE FROM conditions.federation_instance_key`;
    }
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
    // What does not fit an answer is refused by name.
    const wordy = Array.from({ length: 100 }, (_, i) => `a_rather_long_kind_of_situation_${i}`);
    const answer = await requestGrants(exchange.publisher, B, selections(500, wordy));
    expect(Buffer.byteLength(JSON.stringify(answer))).toBeLessThan(MESSAGE_MAX_BYTES);
    const refused = answer.results.flatMap((r) => ("refused" in r ? [r.refused] : []));
    expect(new Set(refused)).toEqual(new Set(["too_many_grants"]));
    expect(refused.length).toBeLessThan(500);
  });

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
    if (!answer.ok || answer.value.done?.evidence == null) throw new Error("not read at once");
    Object.assign(answer.value.done.evidence, { statesUntil: far, recordsUntil: far });
    await exchange.land(held, request, answer.value);
    const standsAfter = async (days: number) => {
      const at = new Date(Date.parse(clock.now) + days * 86_400_000 + 1000).toISOString();
      return (await shown(b, "situation", at)).size;
    };
    expect([await standsAfter(6.9), await standsAfter(7)]).toEqual([1, 0]);
    // Every answer counts anew, and the last one is the last word.
    clock.advance(86_400);
    await ask();
    expect([await standsAfter(6.9), await standsAfter(7)]).toEqual([1, 0]);
  });

  it("does nothing when asked again for the same, and starts over under changed rights", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e", clock.now)] });
    await exchange.ask([CLOSURES]);
    await exchange.walk(EVENTS);
    const rows = () => b.sql`SELECT xmin::text, * FROM conditions.peer_grant`;
    const own = () => a.sql`SELECT xmin::text, * FROM conditions.federation_grant`;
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
    expect(walked.written).toBe(0);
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
      expect((await exchange.fetchPage(EVENTS)).answer).toMatchObject({ ok: false });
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

  it("switches at once, shows nothing until the new origin was read whole, and never falls back", async () => {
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
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    if (!late.answer.ok) throw new Error("refused");
    expect(await exchange.land(late.held, late.request, late.answer.value)).toEqual({
      status: "stale",
    });
    await other.ask([CLOSURES]);
    await other.walk(EVENTS);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([id("from-c")]);
    // C ends it. A still offers the source, and nobody asks it.
    await publishCatalogue(c, { [EVENTS]: { restricted: true } });
    await other.round();
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect(await exchange.ask([CLOSURES])).toMatchObject([
      { status: "conflict", by: "c.example.org" },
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
    // And were B to send A's record under a grant of its own, C would not take it.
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
    expect(landed).toMatchObject({ status: "landed", written: 0, refused: [{ id: id("a1") }] });
    expect(await expected(b, "situation", EVENTS, clock.now)).not.toEqual(
      await shown(c, "situation", clock.now),
    );
  });
});
