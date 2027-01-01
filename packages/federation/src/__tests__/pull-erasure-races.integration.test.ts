import { eraseRecordWithOrigins, readInstanceRevision } from "@openconditions/storage";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type EventsPage, type EventsRequest, PROTOCOL_VERSION } from "../contract/index.js";
import { readControls, readEvents } from "../publish/index.js";
import {
  controlsRequest,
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
