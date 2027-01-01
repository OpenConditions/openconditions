import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CurrentPage, MESSAGE_MAX_BYTES, type Selection } from "../contract/index.js";
import { readOutbox, wirePage } from "../outbox.js";
import { PAGE_BUDGET } from "../publish/index.js";
import { landPushedPage } from "../receive/index.js";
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
  type Rec,
  receiverOf,
  shown,
  startInstance,
} from "./pull-fixtures.integration.js";

/** Records a subscriber was told of and does not have: nothing is said to be complete without them. */

const START = "2026-10-01T10:00:00.000Z";

let a: Instance;
let b: Instance;
let clock: Clock;
let exchange: Exchange;

beforeAll(async () => {
  clock = clockAt(START);
  [a, b] = await Promise.all([
    startInstance(A, clock, { isolatedJournal: true }),
    startInstance(B, clock),
  ]);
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
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
});

const closures: Selection = { source: EVENTS, coverage: { situation: "current" } };

const text = (bytes: number) => [{ lang: "en", text: "x".repeat(bytes) }];

/** Closures that lapse ten minutes after the poll that states them. */
const lapsing = (count: number, bytes: number): Rec[] =>
  Array.from({ length: count }, (_, i) =>
    closure(`c${i}`, START, {
      lon: 4 + i / 1000,
      description: text(bytes),
      expiresAt: new Date(Date.parse(clock.now) + 600_000).toISOString(),
    }),
  );

const state = async () => {
  const grant = await exchange.grant(EVENTS);
  return {
    shown: (await shown(b, "situation", clock.now)).size,
    missing: Object.values(grant.missing).flat().length,
    refused: grant.refused,
  };
};

/** Has the subscriber read the source while every record of it has lapsed, then renews them all. */
async function renewedAfterLapse(count: number, bytes: number): Promise<void> {
  await poll(a, EVENTS, clock.now, { situations: lapsing(count, bytes) });
  clock.advance(1200);
  await exchange.ask([closures]);
  await exchange.round();
  expect(await state()).toEqual({ shown: 0, missing: 0, refused: 0 });
  clock.advance(60);
  await poll(a, EVENTS, clock.now, { situations: lapsing(count, bytes) });
}

describe("records renewed that the subscriber never had", () => {
  it("are all fetched, however many pages that takes, and nothing is said to be unchanged before", async () => {
    await renewedAfterLapse(150, 9_000);
    let bodyPages = 0;
    let unchanged = false;
    for (let i = 0; i < 20; i += 1) {
      const { answer } = await exchange.check();
      const { missing, shown } = await state();
      if (answer.results[0]?.status === "unchanged") {
        expect({ shown, missing }).toEqual({ shown: 150, missing: 0 });
        unchanged = true;
        break;
      }
      const { pages } = await exchange.walk(EVENTS);
      for (const page of pages) {
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
          MESSAGE_MAX_BYTES.CurrentPage,
        );
        if (page.bodies?.length) bodyPages++;
      }
      expect((await state()).shown + (await state()).missing).toBe(150);
    }
    // A single walk can answer on several pages.
    expect(bodyPages).toBeGreaterThan(1);
    expect(unchanged).toBe(true);
    expect(await state()).toEqual({ shown: 150, missing: 0, refused: 0 });
  });

  it("are asked for on the pages a walk already needs", async () => {
    await renewedAfterLapse(12, 100);
    const few = { ...PAGE_BUDGET, rows: 4, items: 4 };
    const first = await exchange.walk(EVENTS, { budget: few });
    const named = first.pages.map((page) => page.bodies?.length ?? 0);
    expect(named.slice(0, 1)).toEqual([0]);
    expect(named.reduce((sum, n) => sum + n, 0)).toBeGreaterThan(0);
    await exchange.round();
    expect(await state()).toEqual({ shown: 12, missing: 0, refused: 0 });
    expect((await exchange.grant(EVENTS)).deadline_at?.getTime()).toBe(
      Date.parse(clock.now) + 600_000,
    );
  });

  it("ends a held record when a shorter renewal has already lapsed", async () => {
    await poll(a, EVENTS, clock.now, { situations: lapsing(1, 100) });
    await exchange.ask([closures]);
    await exchange.round();
    expect(await state()).toMatchObject({ shown: 1 });
    clock.advance(60);
    const short = closure("c0", START, {
      lon: 4,
      description: text(100),
      expiresAt: new Date(Date.parse(clock.now) + 60_000).toISOString(),
    });
    await poll(a, EVENTS, clock.now, { situations: [short] });
    clock.advance(61);
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((page) => page.intervals.flatMap((i) => i.ends ?? []))).toHaveLength(1);
    expect(await state()).toMatchObject({ shown: 0, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });

  it("settles a renewed position when it lapses before the named fetch, then takes a new renewal", async () => {
    await renewedAfterLapse(1, 100);
    await exchange.walk(EVENTS);
    expect(await state()).toMatchObject({ missing: 1 });
    clock.advance(601);
    const { pages } = await exchange.walk(EVENTS);
    expect(pages[0]?.gone).toHaveLength(1);
    expect(await state()).toMatchObject({ shown: 0, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
    await poll(a, EVENTS, clock.now, { situations: lapsing(1, 100) });
    await exchange.round();
    await exchange.round();
    expect(await state()).toMatchObject({ shown: 1, missing: 0 });
  });

  it("prefers an exact named absence to a coarse renewal on that same cut", async () => {
    await renewedAfterLapse(2, 100);
    await exchange.walk(EVENTS);
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const page = answer.value;
    const [gone, present] = page.bodies!;
    expect(page.intervals.flatMap((i) => i.renewals ?? []).flatMap((g) => g.at)).toContain(
      gone!.at,
    );
    const exact = { ...page, bodies: [present!], gone: [{ class: gone!.class, at: gone!.at }] };
    expect(await exchange.land(held, request, exact)).toMatchObject({
      status: "landed",
      done: true,
    });
    expect(await state()).toMatchObject({ shown: 1, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });

  it("does not request a delayed named body again after a newer cancellation arrived", async () => {
    await renewedAfterLapse(1, 100);
    await exchange.walk(EVENTS);
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    expect(answer.value.bodies).toHaveLength(1);
    const { highWaterMark: after } = await readOutbox(a.sql, { now: clock.now });
    await poll(a, EVENTS, clock.advance(60), { situations: [] });
    const removed = wirePage(await readOutbox(a.sql, { after, now: clock.now }));
    expect(removed.orderedItems).toMatchObject([{ operation: "delete" }]);
    await landPushedPage(exchange.receiver, A, removed);
    expect(await exchange.land(held, request, answer.value)).toMatchObject({
      status: "landed",
      done: true,
    });
    expect(await state()).toMatchObject({ shown: 0, missing: 0 });
    await exchange.round();
    expect((await exchange.check()).due).toEqual([]);
  });

  it("does not renew a line whose bounds alone intersect the selected area", async () => {
    const trail = () =>
      closure("around", START, {
        location: {
          geometry: {
            type: "LineString",
            coordinates: [
              [4, 52],
              [4, 53],
              [6, 53],
            ],
          },
          extent: "linear",
          geometryOrigin: "source",
          fuzziness: "exact",
        },
        expiresAt: new Date(Date.parse(clock.now) + 600_000).toISOString(),
      });
    await poll(a, EVENTS, clock.now, { situations: [trail()] });
    await exchange.ask([{ ...closures, area: [4.7, 52.2, 5.1, 52.5] }]);
    await exchange.round();
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [trail()] });
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((p) => p.intervals.flatMap((i) => i.renewals ?? []))).toEqual([]);
    expect(await state()).toMatchObject({ shown: 0, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });

  it("are dropped only once the publisher says they are gone", async () => {
    await renewedAfterLapse(3, 100);
    await exchange.walk(EVENTS);
    expect(await state()).toMatchObject({ shown: 0, missing: 3 });
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: lapsing(2, 100) });
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((p) => p.gone ?? [])).toMatchObject([{ class: "situation" }]);
    expect(await state()).toEqual({ shown: 2, missing: 0, refused: 0 });
  });

  it("stay asked for when a page leaves them out, and a page that leaves out all is no answer", async () => {
    await renewedAfterLapse(3, 100);
    await exchange.walk(EVENTS);
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const { bodies = [], ...page } = answer.value;
    expect(bodies).toHaveLength(3);
    const wrong = { ...bodies[0]!, version: page.version + 1 };
    expect(await exchange.land(held, request, { ...page, bodies: [wrong] })).toMatchObject({
      status: "malformed",
    });
    expect(await exchange.grant(EVENTS)).toEqual(held);
    expect(await state()).toMatchObject({ shown: 0, missing: 3 });
    expect(await exchange.land(held, request, CurrentPage.parse({ ...page, gone: [] }))).toEqual({
      status: "malformed",
      reason: "the page says nothing of the records asked for by name",
    });
    await exchange.land(held, request, CurrentPage.parse({ ...page, bodies: bodies.slice(0, 1) }));
    expect(await state()).toMatchObject({ shown: 1, missing: 2 });
  });
});

it("says a deadline of its own for each of thousands of records, within the bytes a page may take", async () => {
  const many = (seconds: number): Rec[] =>
    Array.from({ length: 9_000 }, (_, i) =>
      closure(`r${i}`, START, {
        lon: 4 + i / 10_000,
        expiresAt: new Date(Date.parse(START) + (seconds + i) * 1000).toISOString(),
      }),
    );
  await poll(a, EVENTS, clock.now, { situations: many(20_000) });
  await exchange.ask([closures]);
  await exchange.walk(EVENTS);
  clock.advance(60);
  await poll(a, EVENTS, clock.now, { situations: many(40_000) });
  const said = exchange.said.length;
  await exchange.walk(EVENTS);
  const pages = exchange.said.slice(said).map(({ answer }) => answer);
  const renewed = pages.flatMap((page) =>
    (page["intervals"] as CurrentPage["intervals"]).flatMap((i) => i.renewals ?? []),
  );
  expect(renewed).toHaveLength(9_000);
  for (const page of pages) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(
      MESSAGE_MAX_BYTES.CurrentPage,
    );
  }
  const [row] = await b.sql<{ last: Date }[]>`
    SELECT max(expires_at) AS last FROM conditions.peer_member`;
  expect(row?.last.toISOString()).toBe("2026-10-01T23:36:39.000Z");
  // Only the earliest deadline changes. A sparse walk must find the next
  // one, even across a page boundary and without loading the other bodies.
  const first = closure("r0", START, {
    lon: 4,
    expiresAt: new Date(Date.parse(START) + 60_000_000).toISOString(),
  });
  await poll(a, EVENTS, clock.advance(60), { situations: [first] }, { complete: false });
  const sparse = await exchange.walk(EVENTS);
  expect(sparse.written).toBe(0);
  expect((await exchange.grant(EVENTS)).deadline_at?.getTime()).toBe(
    Date.parse(START) + 40_001_000,
  );
}, 120_000);

describe("a record no page can carry", () => {
  const big = (over: Rec = {}) =>
    closure("big", START, { description: text(PAGE_BUDGET.bytes), ...over });

  it("is withheld by name from a first read, and comes once it fits", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("one", START), big()] });
    await exchange.ask([closures]);
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((p) => p.withheld ?? [])).toMatchObject([{ class: "situation" }]);
    // The rest is shown, and what is missing of it is counted.
    expect(await state()).toEqual({ shown: 1, missing: 0, refused: 1 });
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
    clock.advance(60);
    await poll(a, EVENTS, clock.now, {
      situations: [closure("one", START), closure("big", START)],
    });
    await exchange.round();
    expect(await state()).toEqual({ shown: 2, missing: 0, refused: 0 });
  });

  it("is withheld by name when it grew, and no longer shown as it was", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: [closure("one", START), closure("big", START)],
    });
    await exchange.ask([closures]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [closure("one", START), big()] });
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((p) => p.withheld ?? [])).toHaveLength(1);
    expect(await state()).toEqual({ shown: 1, missing: 0, refused: 1 });
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [closure("one", START)] });
    await exchange.round();
    expect(await state()).toEqual({ shown: 1, missing: 0, refused: 0 });
  });

  it("is asked for by name once, and not again with each renewal", async () => {
    const until = () => new Date(Date.parse(clock.now) + 600_000).toISOString();
    const publish = () =>
      poll(a, EVENTS, clock.now, {
        situations: [closure("one", START), big({ expiresAt: until() })],
      });
    await publish();
    clock.advance(1200);
    await exchange.ask([closures]);
    await exchange.round();
    clock.advance(60);
    await publish();
    await exchange.walk(EVENTS);
    expect(await state()).toMatchObject({ missing: 1 });
    const { pages } = await exchange.walk(EVENTS);
    expect(pages.flatMap((p) => p.withheld ?? [])).toHaveLength(1);
    expect(await state()).toEqual({ shown: 1, missing: 0, refused: 1 });
    for (let i = 0; i < 2; i++) {
      clock.advance(60);
      await publish();
      const { pages: renewed } = await exchange.walk(EVENTS);
      expect(renewed.flatMap((p) => p.intervals.flatMap((s) => s.renewals ?? []))).toHaveLength(1);
      expect(await state()).toEqual({ shown: 1, missing: 0, refused: 1 });
    }
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
  });
});
