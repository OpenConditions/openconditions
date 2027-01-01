/**
 * What a grant's holder may have is one question, whether a walk comes to a
 * record or the holder asks for it by its position.
 */
import { setPermissions } from "@openconditions/test-database";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Place, PROTOCOL_VERSION } from "../contract/index.js";
import { readOutbox, wirePage } from "../outbox.js";
import { PAGE_BUDGET, readCurrentPage, readEvents } from "../publish/index.js";
import * as rows from "../publish/rows.js";
import {
  A,
  B,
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
  startInstance,
} from "./pull-fixtures.integration.js";

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let publisher: Instance;
let receiver: Instance;
let exchange: Exchange;

beforeAll(async () => {
  [publisher, receiver] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
}, 120_000);
afterAll(async () => {
  await Promise.all([publisher?.db.close(), receiver?.db.close()]);
});
beforeEach(async () => {
  clock.now = START;
  await publishCatalogue(publisher);
  exchange = new Exchange(publisherOf(publisher, clock), receiverOf(receiver, clock));
});
afterEach(async () => {
  await Promise.all([clear(publisher), clear(receiver)]);
});

const derived = (local: string): Rec => {
  const draft = closure(local, clock.now);
  return { ...draft, provenance: { ...(draft["provenance"] as Rec), origin: "derived" } };
};

const placeOf = async (local: string): Promise<Place> => {
  const [row] = await publisher.sql<{ at: string }[]>`
    SELECT position::text AS at FROM conditions.situation
     WHERE id = ${`oc:situation:${EVENTS}:${local}`}`;
  return { class: "situation", at: Number(row?.at) };
};

/** A first page that also asks for the records at `bodies`. */
async function askFor(bodies: Place[]) {
  const { request } = await exchange.fetchPage(EVENTS);
  const read = await readCurrentPage(exchange.publisher, B, { ...request, bodies });
  if (!read.ok) throw new Error(JSON.stringify(read.refusal));
  return read.value.page;
}

const ids = (items: readonly { record: Record<string, unknown> }[]) =>
  items.map((i) => i.record["id"]);

describe("a record asked for by its position", () => {
  it("is gone when its source keeps what is derived from it to itself, as it is for a walk", async () => {
    await setPermissions(publisher.sql, EVENTS, { derive: "no" });
    await poll(publisher, EVENTS, clock.now, {
      situations: [closure("stated", clock.now), derived("worked-out")],
    });
    await exchange.ask([{ source: EVENTS, coverage: { situation: "current" } }]);
    const places = [await placeOf("stated"), await placeOf("worked-out")];
    const page = await askFor(places);
    const stated = [`oc:situation:${EVENTS}:stated`];
    expect(ids(page.intervals.flatMap((i) => i.items))).toEqual(stated);
    expect(ids(page.bodies ?? [])).toEqual(stated);
    expect(page.gone).toEqual([places[1]]);
  });

  it("is gone once its own deadline passed, or outside what was asked for", async () => {
    const expiresAt = new Date(Date.parse(START) + 60_000).toISOString();
    await poll(publisher, EVENTS, clock.now, {
      situations: [
        closure("brief", clock.now, { expiresAt }),
        closure("far", clock.now, { lon: 6.9, lat: 53.2 }),
        closure("near", clock.now),
      ],
    });
    await exchange.ask([
      { source: EVENTS, coverage: { situation: "current" }, area: [4, 52, 5.5, 52.9] },
    ]);
    clock.advance(61);
    const places = await Promise.all(["brief", "far", "near"].map(placeOf));
    const page = await askFor(places);
    expect(ids(page.bodies ?? [])).toEqual([`oc:situation:${EVENTS}:near`]);
    expect(page.gone).toEqual(places.slice(0, 2));
  });
});

it("stops a byte-limited page at the first unsent record and resumes there", async () => {
  const local = ["one", "two", "six"];
  await poll(publisher, EVENTS, clock.now, { situations: local.map((s) => closure(s, START)) });
  await exchange.ask([{ source: EVENTS, coverage: { situation: "current" } }]);
  const { request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  const items = answer.value.intervals.flatMap((i) => i.items);
  const bytes = Math.ceil(1.6 * Buffer.byteLength(JSON.stringify(items[0])));
  const budget = { ...PAGE_BUDGET, rows: 30, bytes };
  const scans = vi.spyOn(rows, "scanRows");
  const loads = vi.spyOn(rows, "loadGiven");
  try {
    const read = await readCurrentPage(exchange.publisher, B, request, budget);
    if (!read.ok) throw new Error("refused");
    expect(read.value.examined).toBe(3);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(loads).toHaveBeenCalledTimes(1);
    const bodies = items.map(({ at }) => ({ class: "situation" as const, at }));
    const named = await readCurrentPage(exchange.publisher, B, { ...request, bodies }, budget);
    if (!named.ok) throw new Error("refused");
    expect(named.value.page.bodies).toHaveLength(1);
    expect(named.value.examined).toBe(3);
    expect(scans).toHaveBeenCalledTimes(1);
    expect(loads).toHaveBeenCalledTimes(2);
  } finally {
    scans.mockRestore();
    loads.mockRestore();
  }
  const { pages } = await exchange.walk(EVENTS, { budget });
  expect(pages).toHaveLength(3);
  expect(ids(pages.flatMap((p) => p.intervals.flatMap((i) => i.items)))).toEqual(ids(items));
});

describe("the two sides of an ordered event", () => {
  it("reports gaps without identifying a derived record after permission narrows", async () => {
    await setPermissions(publisher.sql, EVENTS, { derive: "yes" });
    await poll(publisher, EVENTS, clock.now, {
      situations: [derived("private"), closure("direct", clock.now)],
    });
    clock.advance(10);
    await poll(publisher, EVENTS, clock.now, {
      situations: [{ ...derived("private"), headline: [{ lang: "en", text: "changed" }] }],
    });
    await poll(publisher, EVENTS, clock.advance(10), { situations: [] });
    await setPermissions(publisher.sql, EVENTS, { derive: "no" });
    await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
    const pages = await exchange.events(EVENTS);
    expect(JSON.stringify(pages)).not.toContain("private");
    expect(
      pages.flatMap((page) => page.events.map((event) => [event.operation, event.id])),
    ).toEqual([
      ["create", `oc:situation:${EVENTS}:direct`],
      ["delete", `oc:situation:${EVENTS}:direct`],
    ]);
    expect(pages.flatMap((page) => page.gaps.map((gap) => gap.reason))).toEqual([
      "unproven",
      "unproven",
      "unproven",
    ]);
  });

  it("supersedes a prior grant and resets the public cursor without identifying a withheld delete", async () => {
    await setPermissions(publisher.sql, EVENTS, { derive: "yes" });
    await poll(publisher, EVENTS, clock.now, { situations: [derived("private")] });
    await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
    const old = await exchange.grant(EVENTS);
    const held = await readOutbox(publisher.sql, {});
    expect(held.orderedItems).toMatchObject([{ recordId: `oc:situation:${EVENTS}:private` }]);
    await poll(publisher, EVENTS, clock.advance(10), { situations: [] });
    await setPermissions(publisher.sql, EVENTS, { derive: "no" });
    const answer = await readEvents(exchange.publisher, B, {
      type: "EventsRequest",
      protocol: PROTOCOL_VERSION,
      origin: A,
      audience: B,
      grant: old.grant_id,
      generation: old.generation,
      epoch: old.epoch,
    });
    expect(answer.ok).toBe(false);
    expect(JSON.stringify(answer)).not.toContain("private");
    const page = wirePage(await readOutbox(publisher.sql, { after: held.highWaterMark }));
    expect(page).toMatchObject({ orderedItems: [], gap: { reason: "restricted", reset: true } });
    expect(JSON.stringify(page)).not.toContain("private");
    expect(page.highWaterMark).not.toBe(held.highWaterMark);
  });

  it("proves prior membership from the line when its box overlaps the grant", async () => {
    const around = [
      [4, 52],
      [4, 53],
      [6, 53],
    ];
    const through = [
      [4, 52.3],
      [6, 52.4],
    ];
    for (const coordinates of [around, through, around]) {
      await poll(publisher, EVENTS, clock.advance(10), {
        situations: [
          closure("road", clock.now, {
            location: {
              geometry: { type: "LineString", coordinates },
              extent: "linear",
              geometryOrigin: "source",
              fuzziness: "exact",
            },
          }),
        ],
      });
    }
    await poll(publisher, EVENTS, clock.advance(10), { situations: [] });
    await exchange.ask([
      { source: EVENTS, coverage: { situation: "events" }, area: [4.7, 52.2, 5.1, 52.5] },
    ]);
    const pages = await exchange.events(EVENTS);
    expect(
      pages.flatMap((page) => page.events.map((event) => [event.operation, event.revision])),
    ).toEqual([
      ["create", 2],
      ["exit", 3],
    ]);
    expect(pages.flatMap((page) => page.gaps)).toEqual([]);
  });
});
