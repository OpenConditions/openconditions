import { eraseRecordWithOrigins, liftRecord, readInstanceRevision } from "@openconditions/storage";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  ControlsPage,
  type EventsPage,
  type EventsRequest,
  PROTOCOL_VERSION,
} from "../contract/index.js";
import { PAGE_BUDGET, readControls, readEvents } from "../publish/index.js";
import { hideUntilRead } from "../receive/grants.js";
import {
  controlsRequest,
  DisposalPending,
  disposeBatch,
  landControlsPage,
  landEventsPage,
  nextPageRequest,
  readAgain,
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

/** The operator of the subscriber erases the record, and its service deletes what was received of it. */
const erase = async (dispose = true) => {
  const { from } = await eraseRecordWithOrigins(
    b.sql,
    { class: "situation", id: ERASED },
    { registry, instanceId: B, now: clock.now },
  );
  while (dispose && (await disposeBatch(b.sql)));
  return from;
};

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
  const [from, landed] = await meanwhile(
    writing("federation_tombstone"),
    () => erase(),
    () => exchange.land(held, request, answer.value),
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

it("drops a page of events that lands while its publisher's erasure does", async () => {
  await exchange.walk(EVENTS);
  const { held, request, page } = await fetchEvents();
  await eraseRecordWithOrigins(
    a.sql,
    { class: "situation", id: ERASED },
    { registry, instanceId: A, now: clock.now },
  );
  const [told, landed] = await meanwhile(
    writing("federation_tombstone"),
    () => exchange.controls(),
    () => landEventsPage(receiverOf(b, clock), held, request, page),
  );
  expect(told).toMatchObject([{ landed: { status: "landed", erased: 1 } }]);
  expect(landed).toEqual({ status: "stale" });
  await nothingLeft();
});

it("passes over a control it does not know, and counts it", async () => {
  await exchange.round();
  await eraseRecordWithOrigins(
    a.sql,
    { class: "situation", id: ERASED },
    { registry, instanceId: A, now: clock.advance(5) },
  );
  await exchange.check();
  const held = await exchange.grant(EVENTS);
  const request = controlsRequest(exchange.receiver, held);
  const read = await readControls(exchange.publisher, B, request);
  if (!read.ok) throw new Error("refused");
  const [erase] = read.value.controls;
  const at = { ...erase!.at, ordinal: erase!.at.ordinal + 1 };
  const page = ControlsPage.parse({
    ...read.value,
    controls: [erase, { at, kind: "restore", class: "situation", position: 7, since: 1 }],
  });
  const landed = await landControlsPage(exchange.receiver, held, request, page);
  expect(landed).toEqual({ status: "landed", erased: 1, unknown: ["restore"] });
  expect([...(await shown(b, "situation", clock.now)).keys()]).not.toContain(ERASED);
  // It is over with them: none is asked for again, and the source is read on.
  expect(await exchange.grant(EVENTS)).toMatchObject({
    control_version: page.through.version,
    controls_pending: false,
  });
  await exchange.round();
  expect((await exchange.check()).due).toEqual([]);
  // Its place among the others has to be right all the same.
  const next = await exchange.grant(EVENTS);
  expect(
    await landControlsPage(exchange.receiver, next, controlsRequest(exchange.receiver, next), page),
  ).toEqual({ status: "malformed", reason: "erasures are out of order" });
});

it("gets a record back with the next check once its erasure here is lifted", async () => {
  await exchange.round();
  await erase();
  await exchange.round();
  await nothingLeft();
  expect(await liftRecord(b.sql, ERASED)).toBe(true);
  // Its publisher changed nothing since, so a check alone would say nothing of it.
  expect((await exchange.check()).due).toEqual([]);
  expect(await readAgain(b.sql, ERASED, clock.now)).toEqual([A]);
  expect((await shown(b, "situation", clock.now)).size).toBe(1);
  expect((await exchange.check()).due).toMatchObject([{ walk: true }]);
  await exchange.walk(EVENTS);
  expect((await shown(b, "situation", clock.now)).has(ERASED)).toBe(true);
  expect((await exchange.check()).due).toEqual([]);
  // One of a source or class that is not read asks nobody anything.
  expect(await readAgain(b.sql, "oc:situation:elsewhere:one", clock.now)).toEqual([]);
  expect(await readAgain(b.sql, `oc:feature:${EVENTS}:one`, clock.now)).toEqual([]);
});

it("gets a record back whose erasure here is lifted while its source is not shown yet", async () => {
  await erase();
  // The page it was on was read while the erasure stood, and another is still to come.
  const first = await exchange.fetchPage(EVENTS, { ...PAGE_BUDGET, rows: 1 });
  if (!first.answer.ok) throw new Error("refused");
  expect(await exchange.land(first.held, first.request, first.answer.value)).toMatchObject({
    status: "landed",
    erased: 1,
    done: false,
  });
  expect(await liftRecord(b.sql, ERASED)).toBe(true);
  expect(await readAgain(b.sql, ERASED, clock.now)).toEqual([A]);
  await exchange.walk(EVENTS);
  expect((await shown(b, "situation", clock.now)).has(ERASED)).toBe(true);

  // Hidden for an erasure of something else, whose changes alone would bring nothing of it.
  await erase();
  await exchange.round();
  const { ref } = await exchange.grant(EVENTS);
  await b.sql.begin((tx) => hideUntilRead(tx, [ref], "erasure"));
  expect(await liftRecord(b.sql, ERASED)).toBe(true);
  expect(await readAgain(b.sql, ERASED, clock.now)).toEqual([A]);
  await exchange.round();
  expect((await shown(b, "situation", clock.now)).has(ERASED)).toBe(true);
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

it("keeps an unseen erased position across a walk and regrant", async () => {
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
  expect((await exchange.controls()).flatMap((c) => c.page.controls)).toContainEqual(
    expect.objectContaining({ position: gone.position, class: "situation" }),
  );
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
});

it("keeps records that only refer to an erased id without the reference and rejects a renamed statement, but keeps a coexisting report", async () => {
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
  const held = await shown(b, "situation", clock.now);
  expect([...held.keys()].sort()).toEqual([
    `oc:situation:${EVENTS}:after`,
    `oc:situation:${EVENTS}:allowed`,
    kept,
  ]);
  expect(held.get(`oc:situation:${EVENTS}:after`)).not.toHaveProperty("relations");
  expect(held.get(`oc:situation:${EVENTS}:allowed`)).toHaveProperty("relations");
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
        controls: [
          { kind: "erase", at, class: cls, position: Number(place?.position), referred: true },
        ],
      }),
    ).toMatchObject({ status: "landed" });
    expect((await shown(b, "observation", clock.now)).size).toBe(0);
    await exchange.land(held, request, answer.value);
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_series
      UNION ALL SELECT 1 FROM conditions.peer_reading
      UNION ALL SELECT 1 FROM conditions.peer_member WHERE class='observation'`,
    ).toEqual([]);
  },
);

describe("the erasure of a record outside the selection", () => {
  const FAR = `oc:situation:${EVENTS}:far`;
  const NEAR = `oc:situation:${EVENTS}:near`;
  const AMSTERDAM = {
    source: EVENTS,
    coverage: { situation: "events" as const },
    area: [4.7, 52.2, 5.1, 52.5] as [number, number, number, number],
  };
  const publishBoth = (near: Record<string, unknown> = {}) =>
    poll(a, EVENTS, clock.now, {
      situations: [
        closure("far", clock.now, { lon: 6.5, lat: 53.2 }),
        closure("near", clock.now, near),
        closure("plain", clock.now),
      ],
    });
  const refers = { relations: [{ ref: { class: "situation", id: FAR }, relation: "related" }] };
  const eraseFar = () =>
    eraseRecordWithOrigins(
      a.sql,
      { class: "situation", id: FAR },
      { registry, instanceId: A, now: clock.advance(5) },
    );
  const names = async () =>
    [...(await shown(b, "situation", clock.now)).keys()].map((id) => id.split(":").at(-1)).sort();
  const history = async () =>
    (
      await b.sql`SELECT operation, split_part(record_id, ':', 4) AS name, record
        FROM conditions.peer_events(${clock.now}) ORDER BY version, ordinal`
    ).map((e) => `${e["operation"]} ${e["name"]}`);

  it("changes nothing where no other record named it", async () => {
    await exchange.ask([AMSTERDAM]);
    clock.advance(5);
    await publishBoth();
    await exchange.round();
    const before = { names: await names(), history: await history() };
    expect(before.names).toEqual(["near", "plain"]);
    const { ref, base, event_version } = await exchange.grant(EVENTS);
    const { restrictedRevision } = await readInstanceRevision(b.sql);
    await eraseFar();
    const { due } = await exchange.check();
    expect(due).toContainEqual(expect.objectContaining({ ref, controls: true }));
    const [told] = await exchange.controls();
    expect(told!.page.controls).toMatchObject([{ class: "situation", referred: false }]);
    expect({ names: await names(), history: await history() }).toEqual(before);
    expect(await exchange.grant(EVENTS)).toMatchObject({ state: "current", base, event_version });
    expect((await readInstanceRevision(b.sql)).restrictedRevision).toBe(restrictedRevision);
    await exchange.round();
    expect((await exchange.check()).due).toEqual([]);
  });

  it("hides the selection until what changed was read where another record named it", async () => {
    await exchange.ask([AMSTERDAM]);
    clock.advance(5);
    await publishBoth(refers);
    await exchange.round();
    expect(await names()).toEqual(["near", "plain"]);
    const all = await history();
    const { base, base_version } = await exchange.grant(EVENTS);
    // A walk that began before the erasure proves nothing about it.
    const old = await exchange.fetchPage(EVENTS);
    if (!old.answer.ok) throw new Error("refused");
    await eraseFar();
    await exchange.check();
    const [told] = await exchange.controls();
    expect(told!.page.controls).toMatchObject([{ class: "situation", referred: true }]);
    expect(await names()).toEqual([]);
    expect(await exchange.land(old.held, old.request, old.answer.value)).toEqual({
      status: "stale",
    });
    expect(await exchange.grant(EVENTS)).toMatchObject({ state: "pending", base, walk: null });
    const { request } = await exchange.fetchPage(EVENTS);
    expect(request.base).toBe(base);
    const { pages } = await exchange.walk(EVENTS);
    expect(pages[0]!.baseVersion).toBe(base_version);
    expect(await names()).toEqual(["near", "plain"]);
    expect((await shown(b, "situation", clock.now)).get(NEAR)).not.toHaveProperty("relations");
    // Events of other records are kept. Those that could name it are told again without it.
    expect(await history()).not.toContain("create near");
    expect(await history()).toContain("create plain");
    await exchange.events(EVENTS);
    expect((await history()).filter((e) => e === "create near")).toHaveLength(1);
    expect(await history()).toEqual(expect.arrayContaining(all));
    await reclaimReceived(b.sql, { now: clock.now });
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_event WHERE record::text LIKE ${`%${FAR}%`}
        UNION ALL SELECT 1 FROM conditions.peer_record WHERE record::text LIKE ${`%${FAR}%`}`,
    ).toEqual([]);
    expect((await exchange.check()).due).toEqual([]);
  });

  it("takes no later base for what it read before an erasure cut the read short", async () => {
    const area: [number, number, number, number] = [5.5, 51.2, 6, 51.6];
    const inside = { lon: 5.8, lat: 51.4 };
    const publish = (moving: { lon?: number; lat?: number }, names = ["far", "near", "moving"]) =>
      poll(a, EVENTS, clock.now, {
        situations: names.map((name) =>
          closure(name, clock.now, {
            ...(name === "near" ? refers : {}),
            ...(name === "far" ? { lon: 6.5, lat: 53.2 } : {}),
            ...(name === "moving" ? moving : {}),
          }),
        ),
      });
    await publish({});
    await exchange.ask([{ ...AMSTERDAM, area }]);
    await exchange.round();
    expect(await names()).toEqual([]);

    // It moves into the area, and the first page that says so lands.
    clock.advance(5);
    await publish(inside);
    await exchange.check();
    for (let landed = 0; landed === 0; ) {
      const page = await exchange.fetchPage(EVENTS, { ...PAGE_BUDGET, rows: 1 });
      if (!page.answer.ok) throw new Error("refused");
      const result = await exchange.land(page.held, page.request, page.answer.value);
      expect(result).toMatchObject({ status: "landed", done: false });
      landed = result.status === "landed" ? result.written : 0;
    }
    await eraseFar();
    await exchange.check();
    await exchange.controls();
    expect(await exchange.grant(EVENTS)).toMatchObject({ state: "pending", walk: null });

    // It moved on before the changes could be read anew. Nothing of the source is in the area.
    clock.advance(60);
    await publish({}, ["near", "moving"]);
    for (let i = 0; i < 4; i += 1) {
      await exchange.round();
      expect(await names(), `${i} polls later`).toEqual([]);
      clock.advance(600);
      await publish({}, ["near", "moving"]);
    }
    expect(await exchange.grant(EVENTS)).toMatchObject({ state: "current" });
  });

  it("shows a hidden selection again when a check finds nothing changed since", async () => {
    await exchange.ask([AMSTERDAM]);
    await publishBoth(refers);
    await exchange.round();
    await b.sql`UPDATE conditions.peer_grant SET state = 'pending', reason = 'erasure'
                 WHERE state = 'current'`;
    expect(await names()).toEqual([]);
    expect((await exchange.check()).due).toEqual([]);
    expect(await names()).toEqual(["near", "plain"]);
  });

  it("deletes the readings of a feature the grant does not have, and hides no others", async () => {
    await poll(a, FLOW, clock.now, {
      features: [site("one", clock.now), site("two", clock.now)],
      observations: [speed("one", 30, clock.now), speed("two", 40, clock.now)],
    });
    await exchange.ask([
      { source: FLOW, properties: ["traffic.speed"], coverage: { observation: "current" } },
    ]);
    await exchange.round();
    const values = async () =>
      [...(await shown(b, "observation", clock.now)).values()].map(
        (o) => (o["result"] as { value: number }).value,
      );
    expect((await values()).sort()).toEqual([30, 40]);
    const old = await exchange.fetchPage(FLOW);
    if (!old.answer.ok) throw new Error("refused");
    await eraseRecordWithOrigins(
      a.sql,
      { class: "feature", id: `oc:feature:${FLOW}:one` },
      { registry, instanceId: A, now: clock.advance(5) },
    );
    await exchange.check();
    await exchange.controls();
    expect(await values()).toEqual([40]);
    expect(await exchange.land(old.held, old.request, old.answer.value)).toEqual({
      status: "stale",
    });
    await exchange.walk(FLOW);
    expect(await values()).toEqual([40]);
  });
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

it("drops a bodyless exit before the current record that was derived from the erased one", async () => {
  const link = `oc:situation:${EVENTS}:link`;
  await poll(a, EVENTS, clock.advance(1), {
    situations: [closure("one", clock.now), closure("two", clock.now), closure("link", clock.now)],
  });
  await exchange.round();
  for (const table of ["peer_record", "peer_event"]) {
    await b.sql.unsafe(
      `UPDATE conditions.${table} SET record = jsonb_set(record, '{provenance,derivedFrom}', $1::text::jsonb)
        WHERE record_id = $2`,
      [JSON.stringify({ records: [{ id: ERASED }] }), link],
    );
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
        controls: [
          {
            kind: "erase",
            at,
            class: "situation",
            position: Number(event.position),
            referred: false,
          },
        ],
      },
      { deferDisposal: true },
    ),
  ).toEqual({ status: "landed", erased: 1, unknown: [] });
  expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([
    `oc:situation:${EVENTS}:two`,
  ]);
  expect(await exits()).toEqual([]);
  expect(
    await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id=${link} AND operation='exit'`,
  ).toHaveLength(1);
  await reclaimReceived(b.sql, { now: clock.now, batch: 1, historyBudgetMs: 30_000 });
  expect(
    await b.sql`SELECT 1 FROM conditions.peer_event WHERE record_id IN (${link},${ERASED})
      UNION ALL SELECT 1 FROM conditions.peer_record WHERE record_id IN (${link},${ERASED})`,
  ).toEqual([]);
  expect(await exchange.grant(EVENTS)).toMatchObject({
    event_version: grant.event_version,
    event_ordinal: grant.event_ordinal,
  });
});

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

/** What a reader is told, without what each instance notes of itself. */
const without = <T extends object>(rows: T[], ...keys: string[]) =>
  rows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key))));

it.each(["live", "ended"] as const)(
  "keeps a %s closure and its history when its publisher erases the record it referred to",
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
    const before = { told: await told(b) };
    const of = (events: Record<string, unknown>[]) =>
      events.filter((e) => e["record_id"] === LINK).map((e) => e["operation"]);
    const end = now === "ended" ? ["delete"] : [];
    expect(of(before.told.events)).toEqual(["create", "update", "update", ...end]);

    await eraseAtPublisher();
    const grant = (await exchange.grants())[0]!;
    expect((await exchange.check()).due).toMatchObject([{ controls: true }, { controls: true }]);
    await exchange.controls();
    await noReference();
    // Everything it said is there at once, and nothing is asked for again.
    const rest = before.told.events.filter((e) => e["record_id"] !== ERASED);
    for (const use of ["display", "alerts"]) {
      const { events, gaps } = await told(b, use);
      expect(gaps).toEqual([]);
      expect(without(events, "record")).toEqual(without(rest, "record"));
      expect(events.some(({ record }) => JSON.stringify(record).includes('"relations"'))).toBe(
        false,
      );
    }
    expect((await shown(b, "situation", clock.now)).has(LINK)).toBe(now === "live");
    expect((await exchange.grants()).find((g) => g.ref === grant.ref)).toMatchObject({
      state: "current",
      base: grant.base,
      event_version: grant.event_version,
      event_ordinal: grant.event_ordinal,
    });
    await readEach(exchange);
    await expectToldAsAnew(["display", "alerts"]);
    expect(await shown(b, "situation", clock.now)).toEqual(
      await expected(a, "situation", EVENTS, clock.now),
    );
    expect((await exchange.check()).due).toEqual([]);
  },
  60_000,
);

it("keeps what only refers to a record its own operator erases, now and whenever it is sent again", async () => {
  clock.advance(5);
  await publish(link("beside it"), closure("later", clock.now));
  clock.advance(5);
  await publish(link("still beside it"), closure("later", clock.now));
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  const before = (await told(b)).events.filter((e) => e["record_id"] !== ERASED);
  const held = async () => {
    const rows = await shown(b, "situation", clock.now);
    expect(rows.get(LINK)).toBeDefined();
    expect(rows.get(LINK)).not.toHaveProperty("relations");
    return [...rows.keys()].map((id) => id.split(":").at(-1)).sort();
  };
  const history = async () => {
    const { events, gaps } = await told(b);
    expect(gaps).toEqual([]);
    expect(JSON.stringify(events)).not.toContain(ERASED);
    return events;
  };
  // Before anything is deleted, and after.
  expect(await erase(false)).toEqual([A]);
  for (const step of ["hidden", "disposed"]) {
    if (step === "disposed") while (await disposeBatch(b.sql));
    expect(await held(), step).toEqual(["later", "link", "two"]);
    expect(without(await history(), "record"), step).toEqual(without(before, "record"));
  }
  await noReference();
  expect((await exchange.check()).due).toEqual([]);
  // Its publisher erased nothing and goes on naming it: in a changed record, and in all of them.
  clock.advance(5);
  await publish(link("once more"), closure("later", clock.now));
  await exchange.round();
  expect(await held()).toEqual(["later", "link", "two"]);
  expect((await history()).at(-1)).toMatchObject({ record_id: LINK, operation: "update" });
  await exchange.ask([]);
  await exchange.ask([DISPLAY]);
  await exchange.round();
  expect(await held()).toEqual(["later", "link", "two"]);
  await noReference();
});

it("takes the reference out of a page that left before its own operator's erasure", async () => {
  clock.advance(5);
  await publish(link("beside it"));
  clock.advance(5);
  await publish();
  await exchange.walk(EVENTS);
  const { held, request, page } = await fetchEvents();
  // Nobody asked the publisher anything about it, so the page on its way is
  // still the one waited for.
  await erase();
  expect(await landEventsPage(exchange.receiver, held, request, page)).toMatchObject({
    status: "landed",
    gaps: 0,
  });
  await noReference();
  expect(await exchange.grant(EVENTS)).toMatchObject({
    event_version: page.through.version,
    event_ordinal: page.through.ordinal,
  });
  const links = (await told(b)).events.filter((e) => e["record_id"] === LINK);
  expect(links.map((e) => e["operation"])).toEqual(["create", "delete"]);
});

it("keeps an event its publisher could not tell again", async () => {
  clock.advance(5);
  await publish(link("beside it"));
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  await a.sql`UPDATE conditions.federation_outbox SET created_at = ${clock.now}::timestamptz - interval '60 days'`;
  await eraseAtPublisher();
  await exchange.controls();
  await exchange.round();
  const { events, gaps } = await told(b);
  expect(gaps).toEqual([]);
  expect(events.filter((e) => e["record_id"] === LINK)).toMatchObject([
    { operation: "create" },
    { operation: "update" },
  ]);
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
      {
        kind: "erase" as const,
        at,
        class: "feature" as const,
        position: Number(event.position),
        referred: false,
      },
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
      ).toEqual({ status: "landed", erased: 1, unknown: [] });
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
        const next = await exchange.fetchPage(FLOW);
        if (!next.answer.ok) throw new Error("refused");
        await expect(
          exchange.land(next.held, next.request, next.answer.value),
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
