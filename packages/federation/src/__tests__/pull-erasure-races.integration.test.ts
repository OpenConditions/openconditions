import { eraseRecordWithOrigins } from "@openconditions/storage";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { type EventsPage, type EventsRequest, PROTOCOL_VERSION } from "../contract/index.js";
import { readEvents } from "../publish/index.js";
import { landEventsPage, landPushedPage, switchAuthority } from "../receive/index.js";
import {
  A,
  B,
  type Clock,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  type Instance,
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  registry,
  shown,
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
