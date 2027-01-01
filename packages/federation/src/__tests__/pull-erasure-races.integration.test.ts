import { eraseRecordWithOrigins, readInstanceRevision } from "@openconditions/storage";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type EventsPage, type EventsRequest, PROTOCOL_VERSION } from "../contract/index.js";
import { readControls, readEvents } from "../publish/index.js";
import {
  controlsRequest,
  DisposalPending,
  disposeBatch,
  landControlsPage,
  landEventsPage,
  landPushedPage,
  nextPageRequest,
  reclaimReceived,
  switchAuthority,
  takeChecks,
} from "../receive/index.js";
import {
  A,
  B,
  type Clock,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  expected,
  FLOW,
  type Instance,
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  registry,
  shown,
  site,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

/**
 * A landing and what contradicts it at once: an erasure of one of its records,
 * or another choice of origin. Each pair is stopped midway by a lock on what
 * the first of them needs next, so the second always meets it unfinished.
 */

const START = "2026-10-01T10:00:00.000Z";
const ERASED = `oc:situation:${EVENTS}:one`;

let a: Instance;
let b: Instance;
let clock: Clock;
let exchange: Exchange;

beforeAll(async () => {
  clock = clockAt(START);
  [a, b] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
}, 120_000);
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});
beforeEach(async () => {
  clock.now = START;
  await clear(a);
  await clear(b);
  await publishCatalogue(a);
  await write("first");
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
});

const write = (headline: string) =>
  poll(a, EVENTS, clock.now, {
    situations: [
      closure("one", clock.now, { headline: [{ lang: "en", text: headline }] }),
      closure("two", clock.now),
    ],
  });

/** How many statements of this database wait for a lock. */
async function waiting(count: number): Promise<void> {
  for (let i = 0; i < 200; i += 1) {
    const [row] = await b.sql<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
       WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    if ((row?.n ?? 0) >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`nothing came to wait for ${count} locks`);
}

/** Starts `first`, stops it where it meets what `lock` holds, starts `second`, and lets both finish. */
async function meanwhile<T, U>(
  lock: string,
  first: () => Promise<T>,
  second: () => Promise<U>,
): Promise<[T, U]> {
  let running: [Promise<T>, Promise<U>] | undefined;
  await b.sql.begin(async (tx: postgres.TransactionSql) => {
    await tx.unsafe(lock);
    const one = first();
    await waiting(1);
    const two = second();
    await waiting(2);
    running = [one, two];
  });
  return Promise.all(running as [Promise<T>, Promise<U>]);
}

/** Stops whoever writes the table next. */
const writing = (table: string) => `LOCK TABLE conditions.${table} IN SHARE MODE`;

const erase = async () =>
  (
    await eraseRecordWithOrigins(
      b.sql,
      { class: "situation", id: ERASED },
      { registry, instanceId: B, now: clock.now },
    )
  ).from;

async function fetchEvents() {
  const held = await exchange.grant(EVENTS);
  const request: EventsRequest = {
    type: "EventsRequest",
    protocol: PROTOCOL_VERSION,
    origin: A,
    audience: B,
    grant: held.grant_id,
    generation: held.generation,
    epoch: held.epoch,
    ...(held.event_version === null || held.event_ordinal === null
      ? {}
      : { after: { version: held.event_version, ordinal: held.event_ordinal } }),
  };
  const read = await readEvents(publisherOf(a, clock), B, request);
  if (!read.ok) throw new Error("refused");
  return { held, request, page: JSON.parse(JSON.stringify(read.value)) as EventsPage };
}

const nothingLeft = async () => {
  expect((await shown(b, "situation", clock.now)).has(ERASED)).toBe(false);
  expect(
    await b.sql`
      SELECT 'record' AS what FROM conditions.peer_record WHERE record_id = ${ERASED}
      UNION ALL SELECT 'event' FROM conditions.peer_event WHERE record_id = ${ERASED}`,
  ).toEqual([]);
};

async function advertiseErasures() {
  for (const local of ["one", "two"]) {
    await eraseRecordWithOrigins(
      a.sql,
      { class: "situation", id: `oc:situation:${EVENTS}:${local}` },
      { registry, instanceId: A, now: clock.advance(1) },
    );
  }
  expect((await exchange.check()).due).toMatchObject([{ controls: true, walk: true }]);
}

async function landFirstErasure() {
  const grant = await exchange.grant(EVENTS);
  const request = controlsRequest(exchange.receiver, grant);
  const first = await readControls(exchange.publisher, B, request, 1);
  if (!first.ok || !first.value.more) throw new Error("expected two control pages");
  expect(await landControlsPage(exchange.receiver, grant, request, first.value)).toMatchObject({
    status: "landed",
  });
  return first.value.through;
}

it("fences in-flight data through the last control page and resumes from the committed cursor", async () => {
  await exchange.round();
  const visible = () => b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`;
  expect(await visible()).toHaveLength(2);
  const current = await exchange.fetchPage(EVENTS);
  if (!current.answer.ok) throw new Error("refused");
  const events = await fetchEvents();
  await advertiseErasures();
  // An advertisement does not identify a current record to remove yet.
  expect((await shown(b, "situation", clock.now)).size).toBe(2);
  const blocked = async () => {
    expect(await visible()).toEqual([]);
    expect(await nextPageRequest(exchange.receiver, await exchange.grant(EVENTS))).toBeUndefined();
    expect(
      await landEventsPage(exchange.receiver, events.held, events.request, events.page),
    ).toEqual({
      status: "stale",
    });
  };
  await blocked();
  const through = await landFirstErasure();
  expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(1);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await blocked();
  expect(controlsRequest(exchange.receiver, await exchange.grant(EVENTS)).after).toEqual(through);
  const { due, answer } = await exchange.check();
  expect(due).toMatchObject([{ controls: true }]);
  // A second check cannot substitute for landing the end of the backlog.
  expect(
    await takeChecks(exchange.receiver, await exchange.grants(), {
      ...answer,
      results: answer.results.map((result) => ({ ...result, controls: false })),
    }),
  ).toMatchObject([{ controls: true }]);
  await blocked();
  const [last] = await exchange.controls();
  expect(last?.page.more).toBe(false);
  expect(last?.page.controls).toHaveLength(1);
  expect(await exchange.land(current.held, current.request, current.answer.value)).toEqual({
    status: "stale",
  });
  expect(await landEventsPage(exchange.receiver, events.held, events.request, events.page)).toEqual(
    { status: "stale" },
  );
  await exchange.walk(EVENTS);
  expect(await visible()).toEqual([]);
  expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toEqual([]);
});

it("keeps a closed grant's unfinished control cursor when there are no bodies to retain", async () => {
  await advertiseErasures();
  const through = await landFirstErasure();
  await exchange.ask([]);
  expect((await reclaimReceived(b.sql, { now: clock.now })).grants).toBe(0);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
  const renewed = await exchange.grant(EVENTS);
  expect(controlsRequest(exchange.receiver, renewed).after).toEqual(through);
  expect(await nextPageRequest(exchange.receiver, renewed)).toBeUndefined();
  expect((await exchange.controls())[0]?.page.controls).toHaveLength(1);
  await exchange.walk(EVENTS);
});

it("keeps a record out of a page that lands while it is erased here", async () => {
  await exchange.walk(EVENTS);
  clock.advance(60);
  await write("second");
  const { held, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  const [from, landed] = await meanwhile(writing("federation_tombstone"), erase, () =>
    exchange.land(held, request, answer.value),
  );
  expect(from).toEqual([A]);
  expect(landed).toMatchObject({ status: "landed", erased: 1 });
  await nothingLeft();
  clock.advance(60);
  await write("third");
  await exchange.round();
  await nothingLeft();
});

it("keeps its events out of a page that lands while it is erased here", async () => {
  await exchange.walk(EVENTS);
  const { held, request, page } = await fetchEvents();
  const [, landed] = await meanwhile(writing("federation_tombstone"), erase, () =>
    landEventsPage(receiverOf(b, clock), held, request, page),
  );
  expect(landed).toMatchObject({ status: "landed", events: 1 });
  await nothingLeft();
});

it("keeps its events out of a page that lands while its publisher's erasure is pushed", async () => {
  await exchange.walk(EVENTS);
  const { held, request, page } = await fetchEvents();
  const [event] = page.events;
  const pushed = {
    orderedItems: [
      {
        seq: 1,
        txid: "1",
        sourceId: EVENTS,
        sourceEpoch: held.epoch,
        version: 199,
        ordinal: 1,
        operation: "erase",
        recordClass: "situation",
        position: event?.position,
        createdAt: clock.now,
      },
    ],
  };
  const [told] = await meanwhile(
    writing("federation_tombstone"),
    () => landPushedPage(receiverOf(b, clock), A, pushed),
    () => landEventsPage(receiverOf(b, clock), held, request, page),
  );
  expect(told).toMatchObject({ landed: 1, skipped: [] });
  await nothingLeft();
});

it("finds a record that is landing for the first time when it is erased", async () => {
  const { held, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  const [landed, from] = await meanwhile(
    writing("peer_member"),
    () => exchange.land(held, request, answer.value),
    erase,
  );
  expect(landed).toMatchObject({ status: "landed", erased: 0 });
  expect(from).toEqual([A]);
  await nothingLeft();
  await exchange.round();
  await nothingLeft();
});

it("lets a page land and another origin be chosen in turn, neither waiting for the other's locks", async () => {
  const { held, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  const [landed, chosen] = await meanwhile(
    "SELECT 1 FROM conditions.peer_grant FOR UPDATE",
    () => exchange.land(held, request, answer.value),
    () => switchAuthority(b.sql, { sourceId: EVENTS, origin: null, by: "test", now: clock.now }),
  );
  expect(landed).toMatchObject({ status: "landed" });
  expect(chosen).toMatchObject({ changed: true });
  // It was read whole before the choice, so it stays until this instance was read whole itself.
  expect((await shown(b, "situation", clock.now)).size).toBe(2);
});

it.each(["control", "push"])(
  "keeps an unseen erased position across a walk and regrant after a %s",
  async (via) => {
    clock.advance(5);
    await poll(a, EVENTS, clock.now, {
      situations: [
        closure("still", clock.now),
        closure("link", clock.now, {
          relations: [{ ref: { class: "situation", id: ERASED }, relation: "related" }],
        }),
      ],
    });
    await exchange.walk(EVENTS);
    const { held, request, page } = await fetchEvents();
    const gone = page.events.find((e) => e.id === ERASED);
    if (!gone) throw new Error("expected an event before the erasure");
    clock.advance(5);
    await eraseRecordWithOrigins(
      a.sql,
      { class: "situation", id: ERASED },
      { registry, instanceId: A, now: clock.now },
    );
    if (via === "control") {
      expect((await exchange.controls()).flatMap((c) => c.page.controls)).toContainEqual(
        expect.objectContaining({ position: gone.position, class: "situation" }),
      );
    } else {
      const result = await landPushedPage(exchange.receiver, A, {
        orderedItems: [
          {
            sourceId: EVENTS,
            sourceEpoch: held.epoch,
            version: page.through.version + 1,
            operation: "erase",
            recordClass: "situation",
            position: gone.position,
          },
        ],
      });
      expect(result.skipped).toEqual([]);
    }
    await exchange.walk(EVENTS);
    expect(await landEventsPage(exchange.receiver, held, request, page)).toEqual({
      status: "stale",
    });
    await nothingLeft();
    await exchange.ask([]);
    await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
    await exchange.walk(EVENTS);
    // Even a replay under a renewed grant must omit this position. An ordinary
    // cancellation, at another position on the same page, remains readable.
    const current = await exchange.grant(EVENTS);
    expect(current.event_version).toBeNull();
    const previous = await readInstanceRevision(b.sql);
    const renewed = { ...request, grant: current.grant_id, generation: current.generation };
    expect(
      await landEventsPage(exchange.receiver, current, renewed, {
        ...page,
        grant: current.grant_id,
        generation: current.generation,
      }),
    ).toMatchObject({ status: "landed" });
    await nothingLeft();
    expect((await readInstanceRevision(b.sql)).restrictedRevision).toBeGreaterThan(
      previous.restrictedRevision,
    );
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record::text LIKE ${`%${ERASED}%`}`,
    ).toEqual([]);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:two' AND operation='delete'`,
    ).toHaveLength(1);
  },
);

it("quarantines signed records referring to an erased id and rejects a renamed statement, but keeps a coexisting report", async () => {
  const same = (name: string) =>
    closure(name, clock.now, { headline: [{ lang: "en", text: "first" }] });
  const related = (name: string, id: string) =>
    closure(name, clock.now, {
      relations: [{ ref: { class: "situation", id }, relation: "related" }],
    });
  clock.advance(1);
  await poll(a, EVENTS, clock.now, {
    situations: [same("one"), same("other"), related("before", ERASED)],
  });
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  expect(await shown(b, "situation", clock.now)).toHaveProperty("size", 3);
  await erase();
  const noReference = async () => {
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_record WHERE record::text LIKE ${`%${ERASED}%`}
      UNION ALL SELECT 1 FROM conditions.peer_event WHERE record::text LIKE ${`%${ERASED}%`}`,
    ).toEqual([]);
  };
  await noReference();
  clock.advance(5);
  const kept = `oc:situation:${EVENTS}:other`;
  await poll(a, EVENTS, clock.now, {
    situations: [
      same("other"),
      same("renamed"),
      related("after", ERASED),
      related("allowed", kept),
    ],
  });
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  await noReference();
  expect([...(await shown(b, "situation", clock.now)).keys()].sort()).toEqual([
    `oc:situation:${EVENTS}:allowed`,
    kept,
  ]);
  expect(await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:renamed'`).toEqual(
    [],
  );
});

it.each(["feature", "observation"] as const)(
  "removes dependent readings across split and overlapping grants on erasure of %s",
  async (cls) => {
    const readings = {
      source: FLOW,
      properties: ["traffic.speed"],
      coverage: { observation: "current" as const },
    };
    const mixed = { ...readings, coverage: { ...readings.coverage, feature: "current" as const } };
    await poll(a, FLOW, clock.now, {
      features: [site("one", clock.now)],
      observations: [speed("one", 30, clock.now)],
    });
    await exchange.ask([readings, mixed, { source: FLOW, coverage: { feature: "current" } }]);
    const grants = await exchange.grants();
    expect(grants).toHaveLength(3);
    for (const grant of grants) {
      const one = new Exchange(exchange.publisher, exchange.receiver);
      one.grant = async () => (await one.grants()).find((g) => g.ref === grant.ref)!;
      await one.walk(FLOW);
    }
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_member WHERE class='observation'`,
    ).toHaveLength(2);
    clock.advance(1);
    await poll(a, FLOW, clock.now, {
      features: [site("one", clock.now)],
      observations: [speed("one", 40, clock.now)],
    });
    const { held, request, answer } = await exchange.fetchPage(FLOW);
    if (!answer.ok) throw new Error("refused");
    const [place] = await b.sql<
      { position: string }[]
    >`SELECT position FROM conditions.peer_member WHERE class=${cls} LIMIT 1`;
    if (cls === "feature") {
      const pushed = await landPushedPage(exchange.receiver, A, {
        orderedItems: [
          {
            sourceId: FLOW,
            sourceEpoch: held.epoch,
            version: answer.value.version + 1,
            operation: "erase",
            recordClass: cls,
            position: Number(place?.position),
          },
        ],
      });
      expect(pushed.skipped).toEqual([]);
    } else {
      const readingsOnly = grants.find((g) => !g.selection.coverage.feature)!;
      const control = controlsRequest(exchange.receiver, readingsOnly);
      const at = { version: answer.value.version + 1, ordinal: 1 };
      expect(
        await landControlsPage(exchange.receiver, readingsOnly, control, {
          ...control,
          type: "ControlsPage",
          history: answer.value.history,
          through: at,
          more: false,
          controls: [{ kind: "erase", at, class: cls, position: Number(place?.position) }],
        }),
      ).toMatchObject({ status: "landed" });
    }
    expect((await shown(b, "observation", clock.now)).size).toBe(0);
    await exchange.land(held, request, answer.value);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_series
      UNION ALL SELECT 1 FROM conditions.peer_reading
      UNION ALL SELECT 1 FROM conditions.peer_member WHERE class='observation'`,
    ).toEqual([]);
  },
);

it("quarantines only dependent event bodies on an unknown erasure until authorized replay", async () => {
  const link = closure("link", clock.now, {
    relations: [{ ref: { class: "situation", id: ERASED }, relation: "related" }],
  });
  await poll(a, EVENTS, clock.advance(1), { situations: [link] });
  await exchange.round();
  const grant = await exchange.grant(EVENTS);
  const linked = () =>
    b.sql`SELECT 1 FROM conditions.peer_events(${clock.now}) WHERE record_id LIKE '%:link'`;
  expect(await linked()).toHaveLength(1);
  const entry = {
    sourceId: EVENTS,
    sourceEpoch: grant.epoch,
    version: (grant.event_version ?? 0) + 1,
    operation: "erase",
    recordClass: "situation",
    position: 100001,
  };
  await landPushedPage(exchange.receiver, A, { orderedItems: [entry] });
  expect((await exchange.grant(EVENTS)).event_version).toBeNull();
  await exchange.walk(EVENTS);
  expect(await linked()).toEqual([]);
  expect(
    await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now}) WHERE operation = 'delete'`,
  ).toHaveLength(2);
  expect(
    await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id LIKE '%:link'`,
  ).toHaveLength(1);
  await exchange.events(EVENTS);
  expect(await linked()).toHaveLength(1);
  expect((await reclaimReceived(b.sql, { now: clock.now, batch: 1 })).events).toBe(1);
  expect(await linked()).toHaveLength(1);
  expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`).toHaveLength(5);
});

it("holds a readings-only scope on an unknown feature erase until a fresh baseline", async () => {
  await poll(a, FLOW, clock.now, {
    features: [site("one", clock.now)],
    observations: [speed("one", 30, clock.now)],
  });
  await exchange.ask([
    { source: FLOW, properties: ["traffic.speed"], coverage: { observation: "current" } },
  ]);
  await exchange.walk(FLOW);
  expect((await shown(b, "observation", clock.now)).size).toBe(1);
  const old = await exchange.fetchPage(FLOW);
  if (!old.answer.ok) throw new Error("refused");
  const [row] = await a.sql<
    { position: string }[]
  >`SELECT position FROM conditions.feature WHERE source_id=${FLOW}`;
  const entry = {
    sourceId: FLOW,
    sourceEpoch: old.held.epoch,
    version: old.answer.value.version + 1,
    operation: "erase",
    recordClass: "feature",
    position: Number(row?.position),
  };
  const push = () => landPushedPage(exchange.receiver, A, { orderedItems: [entry] });
  await eraseRecordWithOrigins(
    a.sql,
    { class: "feature", id: `oc:feature:${FLOW}:one` },
    { registry, instanceId: A, now: clock.now },
  );
  expect((await push()).skipped).toEqual([]);
  const pending = await exchange.grant(FLOW);
  expect(pending).toMatchObject({ state: "pending", base: null });
  expect((await shown(b, "observation", clock.now)).size).toBe(0);
  expect(await exchange.land(old.held, old.request, old.answer.value)).toEqual({ status: "stale" });
  await push();
  expect((await exchange.grant(FLOW)).baseline).toBe(pending.baseline);
  await exchange.walk(FLOW);
  expect((await exchange.grant(FLOW)).state).toBe("current");
  expect((await shown(b, "observation", clock.now)).size).toBe(0);
});

it("never pairs a completed walk or event request with a later cursor", async () => {
  await exchange.walk(EVENTS);
  const old = await exchange.fetchPage(EVENTS);
  if (!old.answer.ok) throw new Error("refused");
  const initial = await fetchEvents();
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  const fresh = await exchange.fetchPage(EVENTS);
  expect(await exchange.land(fresh.held, old.request, old.answer.value)).toEqual({
    status: "stale",
  });
  expect(
    await landEventsPage(exchange.receiver, fresh.held, initial.request, initial.page),
  ).toEqual({ status: "stale" });
});

it.each(["derived from", "related to"] as const)(
  "drops a bodyless exit before its current record only where that is %s the erased one",
  async (how) => {
    const link = `oc:situation:${EVENTS}:link`;
    await poll(a, EVENTS, clock.advance(1), {
      situations: [
        closure("one", clock.now),
        closure("two", clock.now),
        closure("link", clock.now, {
          relations: [{ ref: { class: "situation", id: ERASED }, relation: "related" }],
        }),
      ],
    });
    await exchange.round();
    const gone = how === "derived from";
    if (gone) {
      for (const table of ["peer_record", "peer_event"]) {
        await b.sql.unsafe(
          `UPDATE conditions.${table} SET record =
           jsonb_set(record - 'relations', '{provenance,derivedFrom}', $1::text::jsonb)
          WHERE record_id = $2`,
          [JSON.stringify({ records: [{ id: ERASED }] }), link],
        );
      }
    }
    const grant = await exchange.grant(EVENTS);
    const [event] = await b.sql<{ position: string }[]>`
    SELECT position FROM conditions.peer_event WHERE record_id=${ERASED} LIMIT 1`;
    if (!event) throw new Error("expected a known position");
    await b.sql`
    INSERT INTO conditions.peer_event (grant_ref, history_revision, epoch, version, ordinal, position,
                                      operation, class, record_id, revision, journalled_at, received_at)
    SELECT grant_ref, history_revision, epoch, version + 1, ordinal, position,
           'exit', class, record_id, revision, journalled_at, received_at
      FROM conditions.peer_event WHERE record_id=${link} LIMIT 1`;
    const exits = () =>
      b.sql`SELECT 1 FROM conditions.peer_events(${clock.now}) WHERE operation='exit'`;
    expect(await exits()).toHaveLength(1);
    const [lost] = await b.sql<{ version: string; ordinal: number }[]>`
    SELECT version, ordinal FROM conditions.peer_event WHERE record_id=${link} AND operation='create'`;
    // The same gap before and after its event is deleted, and none for what goes with the erased record.
    const gap = gone
      ? []
      : [
          {
            reason: "refused",
            class: "situation",
            after: [Number(lost?.version), lost!.ordinal - 1],
            through: [Number(lost?.version), lost?.ordinal],
          },
        ];
    const gaps = () =>
      b.sql`SELECT reason, class, jsonb_build_array(after_version, after_ordinal) AS after,
                 jsonb_build_array(through_version, through_ordinal) AS through
            FROM conditions.peer_event_gaps(${clock.now})`;
    expect(await gaps()).toEqual([]);
    const request = controlsRequest(exchange.receiver, grant);
    const { answer } = await exchange.check();
    const at = { version: 4000, ordinal: 1 };
    expect(
      await landControlsPage(
        exchange.receiver,
        grant,
        request,
        {
          ...request,
          type: "ControlsPage",
          history: answer.history,
          through: at,
          more: false,
          controls: [{ kind: "erase", at, class: "situation", position: Number(event.position) }],
        },
        { deferDisposal: true },
      ),
    ).toEqual({ status: "landed", erased: 1 });
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([
      `oc:situation:${EVENTS}:two`,
    ]);
    expect(await exits()).toHaveLength(gone ? 0 : 1);
    expect(await gaps()).toEqual(gap);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id=${link} AND operation='exit'`,
    ).toHaveLength(1);
    await reclaimReceived(b.sql, { now: clock.now, batch: 1, historyBudgetMs: 30_000 });
    expect(
      await b.sql`SELECT operation FROM conditions.peer_event WHERE record_id IN (${link},${ERASED})`,
    ).toEqual(gone ? [] : [{ operation: "exit" }]);
    expect(await gaps()).toEqual(gap);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      event_version: gone ? grant.event_version : Number(lost?.version),
      event_ordinal: gone ? grant.event_ordinal : lost!.ordinal - 1,
    });
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_record WHERE record_id IN (${link},${ERASED})`,
    ).toEqual([]);
  },
);

const LINK = `oc:situation:${EVENTS}:link`;
const link = (text: string, refers = true) =>
  closure("link", clock.now, {
    headline: [{ lang: "en", text }],
    ...(refers
      ? { relations: [{ ref: { class: "situation", id: ERASED }, relation: "related" }] }
      : {}),
  });
const publish = (...drafts: ReturnType<typeof closure>[]) =>
  poll(a, EVENTS, clock.now, {
    situations: [closure("one", clock.now), closure("two", clock.now), ...drafts],
  });
const eraseAtPublisher = () =>
  eraseRecordWithOrigins(
    a.sql,
    { class: "situation", id: ERASED },
    { registry, instanceId: A, now: clock.advance(5) },
  );
const DISPLAY = { source: EVENTS, coverage: { situation: "events" as const } };
const ALERTS = { ...DISPLAY, uses: ["alerts" as const] };

/** Everything a reader of an instance is told of the source's history under one use. */
const told = async ({ sql }: Instance, use = "display") => ({
  events: [
    ...(await sql`
      SELECT version::int AS version, ordinal, operation, position::int AS position, record_id,
             revision, journalled_at, reason, record
        FROM conditions.peer_events(${clock.now}, ${use}) ORDER BY version, ordinal`),
  ],
  gaps: [
    ...(await sql`
      SELECT reason, class, after_version::int, after_ordinal, through_version::int, through_ordinal
        FROM conditions.peer_event_gaps(${clock.now}, ${use}) ORDER BY after_version, after_ordinal`),
  ],
});

/** The gap an event leaves that was refused for its reference: its own position and nothing beside it. */
const gapOf = ({ version, ordinal }: { version: number; ordinal: number }) => ({
  reason: "refused",
  class: "situation",
  after_version: version,
  after_ordinal: ordinal - 1,
  through_version: version,
  through_ordinal: ordinal,
});

/** Reads what holds and what happened under each grant: a source can be held for two uses. */
async function readEach(on: Exchange) {
  for (const { ref } of await on.grants()) {
    const one = new Exchange(on.publisher, on.receiver);
    one.grant = async () => (await one.grants()).find((g) => g.ref === ref)!;
    await one.walk(EVENTS);
    await one.events(EVENTS);
  }
}

/** Has somebody who never read a thing ask for the same, and compares what the two are told. */
async function expectToldAsAnew(uses: string[]) {
  const anew = await startInstance(B, clock);
  try {
    const first = new Exchange(publisherOf(a, clock), receiverOf(anew, clock));
    await first.ask(
      [DISPLAY, ALERTS].filter((s) => uses.includes("uses" in s ? "alerts" : "display")),
    );
    await readEach(first);
    for (const use of uses) expect(await told(b, use), use).toEqual(await told(anew, use));
  } finally {
    await anew.db.close();
  }
}
const noReference = async () =>
  expect(
    await b.sql`
      SELECT 1 FROM conditions.peer_event WHERE record::text LIKE ${`%${ERASED}%`} OR record_id = ${ERASED}
      UNION ALL SELECT 1 FROM conditions.peer_record WHERE record::text LIKE ${`%${ERASED}%`}`,
  ).toEqual([]);

it.each(["live", "ended"] as const)(
  "reads the history of a %s closure again after the record it referred to is erased",
  async (now) => {
    await exchange.ask([DISPLAY, ALERTS]);
    clock.advance(5);
    await publish(link("alone", false));
    clock.advance(5);
    await publish(link("beside it"));
    clock.advance(5);
    await publish(link("still beside it"));
    clock.advance(5);
    if (now === "ended") await publish();
    await readEach(exchange);
    const of = (events: Record<string, unknown>[]) =>
      events.filter((e) => e["record_id"] === LINK).map((e) => e["operation"]);
    const end = now === "ended" ? ["delete"] : [];
    const before = await exchange.grants();
    for (const use of ["display", "alerts"])
      expect(of((await told(b, use)).events)).toEqual(["create", "update", "update", ...end]);
    const naming = (await told(b)).events.filter(({ record }) =>
      JSON.stringify(record).includes('"relations"'),
    ) as unknown as { version: number; ordinal: number }[];
    expect(naming).toHaveLength(2);

    await eraseAtPublisher();
    expect((await exchange.check()).due).toMatchObject([{ controls: true }, { controls: true }]);
    await exchange.controls();
    await noReference();
    for (const use of ["display", "alerts"]) {
      const { events, gaps } = await told(b, use);
      // Only the two that named it have to go. What they told is missing, and said to be.
      expect(of(events)).toEqual(["create", ...end]);
      expect(gaps).toEqual(naming.map(gapOf));
    }
    for (const [i, grant] of (await exchange.grants()).entries()) {
      expect(before[i]!.event_version).toBeGreaterThan(naming[0]!.version);
      expect(grant).toMatchObject({
        state: "current",
        base: before[i]!.base,
        event_version: naming[0]!.version,
        event_ordinal: naming[0]!.ordinal - 1,
      });
    }

    // The next check alone has it read on, also by a service that was restarted.
    exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
    expect((await exchange.check()).due).toMatchObject([{ events: true }, { events: true }]);
    // A release and the same rights again keep the history, and what is owed of it.
    await exchange.ask([]);
    await exchange.ask([DISPLAY, ALERTS]);
    expect((await exchange.check()).due).toMatchObject([{ events: true }, { events: true }]);
    await readEach(exchange);
    expect(of((await told(b)).events)).toEqual([
      "create",
      "update",
      "update",
      ...(now === "ended" ? end : ["update"]),
    ]);
    expect((await told(b)).gaps).toEqual([]);
    await expectToldAsAnew(["display", "alerts"]);
    await noReference();
    expect(await shown(b, "situation", clock.now)).toEqual(
      await expected(a, "situation", EVENTS, clock.now),
    );
    expect((await exchange.check()).due).toEqual([]);
  },
  60_000,
);

it("asks again for an event whose page left before the erasure it refers to", async () => {
  clock.advance(5);
  await publish(link("beside it"));
  clock.advance(5);
  await publish();
  await exchange.walk(EVENTS);
  const { held, request, page } = await fetchEvents();
  await eraseAtPublisher();
  const [place] = await a.sql<Record<string, unknown>[]>`
    SELECT position::int AS position, version::int AS version
      FROM conditions.federation_erasure WHERE record_class = 'situation'`;
  // The push is no answer to anything asked, so the page on its way is still the one waited for.
  expect(
    await landPushedPage(exchange.receiver, A, {
      orderedItems: [
        {
          ...place,
          sourceId: EVENTS,
          sourceEpoch: held.epoch,
          operation: "erase",
          recordClass: "situation",
        },
      ],
    }),
  ).toMatchObject({ landed: 1 });
  const at = page.events.find((e) => e.id === LINK && e.operation === "create")!.at;
  expect(await landEventsPage(exchange.receiver, held, request, page)).toMatchObject({
    status: "landed",
    gaps: 1,
  });
  await noReference();
  expect(await exchange.grant(EVENTS)).toMatchObject({
    event_version: at.version,
    event_ordinal: at.ordinal - 1,
  });
  expect((await told(b)).gaps).toEqual([gapOf(at)]);
  await exchange.events(EVENTS);
  expect((await told(b)).gaps).toEqual([]);
  await expectToldAsAnew(["display"]);
}, 60_000);

it("names the publisher's own gap where a lost event is out of its window by now", async () => {
  clock.advance(5);
  await publish(link("alone", false));
  clock.advance(5);
  await publish(link("beside it"));
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  await eraseAtPublisher();
  await exchange.controls();
  const [lost] = (await told(b)).gaps;
  expect(lost).toMatchObject({ reason: "refused" });
  await a.sql`
    UPDATE conditions.federation_outbox SET created_at = ${clock.now}::timestamptz - interval '60 days'
     WHERE (version, ordinal) <= (${lost!["through_version"]}::bigint, ${lost!["through_ordinal"]}::int)`;
  await exchange.events(EVENTS);
  const { events, gaps } = await told(b);
  expect(gaps).toEqual([{ ...lost, reason: "window", class: "" }]);
  // What was held before that stretch, and never named the erased record, stays.
  expect(events.filter((e) => e["record_id"] === LINK)).toMatchObject([
    { operation: "create" },
    { operation: "update" },
  ]);
});

it("leaves one gap and reads on where a publisher keeps referring to what was erased here", async () => {
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  await erase();
  clock.advance(5);
  await publish(link("beside it"), closure("later", clock.now));
  const last = async () => {
    const { event_version: version, event_ordinal: ordinal } = await exchange.grant(EVENTS);
    return { version, ordinal };
  };
  const [page] = await exchange.events(EVENTS);
  const at = page!.events.find((e) => e.id === LINK)!.at;
  // Asked for once more, in case the publisher had erased it as well.
  expect(await last()).toEqual({ version: at.version, ordinal: at.ordinal - 1 });
  const [repeated] = await exchange.events(EVENTS);
  expect(repeated!.events.map((e) => e.id)).toContain(LINK);
  expect(await last()).toEqual(repeated!.through);
  await noReference();
  const { events, gaps } = await told(b);
  expect(gaps).toEqual([gapOf(at)]);
  expect(events.map((e) => String(e["record_id"]).split(":").at(-1))).toEqual(["two", "later"]);
  expect((await exchange.check()).due.some((due) => due.events)).toBe(false);
});

it("suppresses a known site at commit and resumes bounded disposal while another peer lands", async () => {
  await publishCatalogue(a, {}, ["feature", "situation"]);
  await poll(a, FLOW, clock.now, {
    features: [site("gone", clock.now), site("kept", clock.now)],
    observations: [speed("gone", 30, clock.now), speed("kept", 40, clock.now)],
  });
  await exchange.ask([
    {
      source: FLOW,
      properties: ["traffic.speed"],
      coverage: { observation: "current", feature: "events" },
    },
  ]);
  await exchange.round();
  const id = `oc:feature:${FLOW}:gone`;
  const history = (await exchange.check()).answer.history;
  const delayed = await exchange.fetchPage(FLOW);
  if (!delayed.answer.ok) throw new Error("refused");
  const grant = await exchange.grant(FLOW);
  const [event] = await b.sql<{ position: string }[]>`
    SELECT position FROM conditions.peer_event WHERE record_id = ${id} LIMIT 1`;
  if (!event) throw new Error("expected site history");
  // Seed the landed projection at distinct revisions, and give the
  // site distinct component series, each with a reading and a membership.
  await b.sql`
    INSERT INTO conditions.peer_event (grant_ref, history_revision, dependency_revision, epoch, version,
        ordinal, position, operation, class, record_id, revision, journalled_at, received_at, record)
    SELECT grant_ref, history_revision, dependency_revision, epoch, version + n, ordinal, position, 'update', class,
           record_id, revision + n, journalled_at, received_at,
           jsonb_set(record,'{revision}',to_jsonb(revision + n))
      FROM conditions.peer_event CROSS JOIN generate_series(1,2500) n WHERE record_id = ${id}`;
  await b.sql`
    WITH extra AS (
      INSERT INTO conditions.peer_series (origin,source_id,projection,subject_key,property,qualifier_key,
          subject_kind,feature_id,component_key,polled_state,template_hash,geom,template)
      SELECT origin,source_id,projection,subject_key || ':' || n,property,qualifier_key,
             subject_kind,feature_id,n::text,polled_state,template_hash,geom,
             jsonb_set(template,'{subject,componentKey}',to_jsonb(n::text))
        FROM conditions.peer_series CROSS JOIN generate_series(1,2500) n WHERE feature_id=${id}
      RETURNING ref
    ), readings AS (
      INSERT INTO conditions.peer_reading (series,version,effective_from,fetched_at,received_at,
          valid_until,expires_at,value_num,epoch,digest,reading)
      SELECT x.ref,d.version,d.effective_from,d.fetched_at,d.received_at,d.valid_until,
             d.expires_at,d.value_num,d.epoch,d.digest,
             jsonb_set(d.reading,'{id}',to_jsonb(encode(sha256(convert_to(x.ref::text,'UTF8')),'hex')))
        FROM extra x CROSS JOIN conditions.peer_reading d JOIN conditions.peer_series s ON s.ref=d.series
       WHERE s.feature_id=${id} RETURNING series
    )
    INSERT INTO conditions.peer_member(grant_ref,item,position,body_version,shared_version,baseline,class,expires_at)
    SELECT m.grant_ref,x.series,10000+x.series,m.body_version,m.shared_version,m.baseline,m.class,m.expires_at
      FROM readings x CROSS JOIN conditions.peer_member m JOIN conditions.peer_series s ON s.ref=m.item
     WHERE m.class='observation' AND s.feature_id=${id}`;
  const stored = async () =>
    (
      await b.sql`
    SELECT (SELECT count(*)::int FROM conditions.peer_event WHERE record_id=${id}) AS events,
           (SELECT count(*)::int FROM conditions.peer_series WHERE feature_id=${id}) AS readings`
    )[0];
  const visible = async () =>
    (
      await b.sql`
    SELECT (SELECT count(*)::int FROM conditions.peer_events(${clock.now})) AS events,
           (SELECT count(*)::int FROM conditions.peer_features(${clock.now})) AS sites,
           (SELECT count(*)::int FROM conditions.peer_readings(${clock.now})) AS readings`
    )[0];
  expect(await visible()).toEqual({ events: 2502, sites: 2, readings: 2502 });
  const control = controlsRequest(exchange.receiver, grant);
  const at = { version: 4000, ordinal: 1 };
  const page = {
    ...control,
    type: "ControlsPage" as const,
    history,
    through: at,
    more: false,
    controls: [
      { kind: "erase" as const, at, class: "feature" as const, position: Number(event.position) },
    ],
  };
  const other = await startInstance("other.example.org", clock);
  const restarted = postgres(b.db.url, { max: 1, onnotice: () => {} });
  try {
    await publishCatalogue(other);
    const sparse = (text: string) =>
      poll(other, EVENTS, clock.now, {
        situations: Array.from({ length: 100 }, (_, i) =>
          closure(`other${i}`, clock.now, i === 5 ? { headline: [{ lang: "en", text }] } : {}),
        ),
      });
    await sparse("first");
    const independent = new Exchange(publisherOf(other, clock), receiverOf(b, clock));
    await switchAuthority(b.sql, {
      sourceId: EVENTS,
      origin: other.id,
      by: "test",
      now: clock.now,
    });
    await independent.ask([{ source: EVENTS, coverage: { situation: "current" } }]);
    await independent.walk(EVENTS);
    clock.advance(1);
    await sparse("changed");
    // Stall physical deletion. Suppression and the other peer must be able to
    // commit without the deleter's locks.
    const before = await readInstanceRevision(b.sql);
    let disposal!: ReturnType<typeof disposeBatch>;
    await b.sql.begin(async (tx) => {
      await tx.unsafe(writing("peer_event"));
      expect(
        await landControlsPage(exchange.receiver, grant, control, page, {
          deferDisposal: true,
        }),
      ).toEqual({ status: "landed", erased: 1 });
      disposal = disposeBatch(b.sql);
      await waiting(1);
      // The control transaction is complete, not merely partway through.
      expect(
        await tx`SELECT pg_try_advisory_xact_lock_shared(hashtextextended('peer_erasure', 0)) AS free`,
      ).toEqual([{ free: true }]);
      await b.sql`SELECT 1 FROM conditions.instance_state FOR UPDATE NOWAIT`;
      await b.sql`SELECT 1 FROM conditions.peer_grant WHERE ref=${grant.ref} FOR UPDATE NOWAIT`;
      expect((await readInstanceRevision(b.sql)).restrictedRevision).toBeGreaterThan(
        before.restrictedRevision,
      );
      expect(controlsRequest(exchange.receiver, await exchange.grant(FLOW)).after).toEqual(at);
      expect(await visible()).toEqual({ events: 1, sites: 1, readings: 1 });
      expect(await stored()).toEqual({ events: 2501, readings: 2501 });
      const started = performance.now();
      const progress = async () => {
        expect(await disposeBatch(b.sql)).toBeUndefined();
        await expect(
          landPushedPage(exchange.receiver, A, {
            orderedItems: [
              {
                sourceId: FLOW,
                sourceEpoch: grant.epoch,
                version: 4001,
                operation: "delete",
                recordClass: "feature",
                recordId: id,
                position: Number(event.position),
              },
            ],
          }),
        ).rejects.toBeInstanceOf(DisposalPending);
        expect((await independent.check()).due).toMatchObject([{ walk: true }]);
        return independent.walk(EVENTS);
      };
      const timeout = new Promise<never>((_, reject) => {
        setTimeout(() => reject(new Error("independent peer stalled on disposal")), 5000).unref();
      });
      const walked = await Promise.race([progress(), timeout]);
      expect(walked.written).toBe(1);
      expect(walked.pages[0]?.intervals[0]?.mode).toBe("changes");
      expect(
        (await shown(b, "situation", clock.now)).get(`oc:situation:${EVENTS}:other5`),
      ).toMatchObject({ headline: [{ lang: "en", text: "changed" }] });
      expect(performance.now() - started).toBeLessThan(5000);
    });
    expect(await disposal).toEqual({ events: 999, members: 0, records: 0 });
    expect(await stored()).toEqual({ events: 1502, readings: 2501 });
    exchange = new Exchange(exchange.publisher, receiverOf(b, clock));
    expect(controlsRequest(exchange.receiver, await exchange.grant(FLOW)).after).toEqual(at);
    expect(await exchange.land(delayed.held, delayed.request, delayed.answer.value)).toEqual({
      status: "stale",
    });
    expect(await landControlsPage(exchange.receiver, grant, control, page)).toEqual({
      status: "stale",
    });
    // Continue on a new connection using only the committed database state.
    const step = (origin: string, historyBudgetMs = 0) =>
      reclaimReceived(restarted, { now: clock.now, origin, batch: 500, historyBudgetMs });
    await step(other.id);
    expect(await stored()).toEqual({ events: 1502, readings: 2501 });
    expect((await step(A)).events).toBe(500);
    expect(await stored()).toEqual({ events: 1002, readings: 2501 });
    expect(await visible()).toEqual({ events: 1, sites: 1, readings: 1 });
    expect((await step(A)).events).toBe(500);
    expect((await step(A)).events).toBe(500);
    expect(await stored()).toEqual({ events: 2, readings: 2501 });
    expect(await step(A)).toMatchObject({ events: 2, members: 499, records: 499 });
    expect(await stored()).toEqual({ events: 0, readings: 2003 });
    expect(await visible()).toEqual({ events: 1, sites: 1, readings: 1 });
    await step(A, 30_000);
    expect(await stored()).toEqual({ events: 0, readings: 0 });
    expect(await visible()).toEqual({ events: 1, sites: 1, readings: 1 });
    expect(await b.sql`SELECT 1 FROM conditions.peer_reading`).toHaveLength(1);
    expect(await b.sql`SELECT 1 FROM conditions.peer_erasure`).toEqual([]);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_member WHERE grant_ref=${grant.ref}`,
    ).toHaveLength(2);
  } finally {
    await restarted.end();
    await other.db.close();
  }
}, 60_000);
