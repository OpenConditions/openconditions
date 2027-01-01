import { describe, expect, it } from "vitest";
import {
  type Json,
  meetsBox,
  ProtocolError,
  Subscriber,
  selectionName,
} from "./independent-consumer.js";

/**
 * What the exchange vector has no step for: reports of the crowd, history that
 * grows old under a renewed grant, references to what was erased, and shapes
 * that are more than a point. The messages are written by hand, so neither the
 * publisher nor the receiver of this repository has a say in what is expected.
 */
const A = "a.example.org";
const B = "b.example.org";
const ROADS = "nl-ndw-events";
const START = Date.parse("2026-10-01T10:00:00.000Z");
const DAY = 86_400;
const at = (seconds: number) => new Date(START + seconds * 1000).toISOString();
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

const situation = (source: string, local: string, over: Json = {}): Json => ({
  id: `oc:situation:${source === "crowd" ? A : source}:${local}`,
  class: "situation",
  kind: "incident",
  headline: [{ lang: "en", text: local }],
  location: { geometry: { type: "Point", coordinates: [4.9, 52.37] } },
  freshness: { fetchedAt: at(0) },
  ...over,
  provenance: {
    origin: source === "crowd" ? "crowd" : "feed",
    sourceId: source,
    instanceId: A,
    ...over["provenance"],
  },
});

/** A publisher that says what the test has it say, under one grant of one selection. */
function talk(source: string, over: Json = {}) {
  const selection = { source, coverage: { situation: "events" }, ...over };
  let walks = 100;
  const subscriber = new Subscriber(B, A, [selection], () => uuid(walks++));
  const head = {
    protocol: "0.4",
    origin: A,
    audience: B,
    history: { epoch: uuid(1), startedAt: at(0) },
  };
  const evidence = (until: string) => ({
    polledAt: at(0),
    cadenceSec: 120,
    readingsUntil: until,
    offersUntil: until,
    recordsUntil: until,
  });
  const grant = (now: number) =>
    subscriber.take(
      subscriber.askForGrants(),
      {
        type: "GrantsAnswer",
        ...head,
        results: [
          {
            granted: {
              grant: uuid(2),
              generation: 1,
              epoch: uuid(3),
              selection: selectionName(selection),
              source,
              uses: ["display"],
              rights: { digest: "a".repeat(32) },
              projection: "p",
              expiresAt: at(now + 7 * DAY),
            },
          },
        ],
      },
      at(now),
    );
  const about = (request: Json) => ({
    grant: request["grant"],
    generation: request["generation"],
    epoch: request["epoch"],
    source,
  });
  return {
    subscriber,
    grant,
    /** An answer to a request for a page, which can be held back. */
    page(rest: Json, now: number, request = subscriber.page(source)) {
      const { version = 1, startVersion = version, intervals, next, ...more } = rest;
      subscriber.take(
        request,
        {
          type: "CurrentPage",
          ...head,
          ...about(request),
          walk: request["walk"],
          page: request["page"],
          baseVersion: subscriber.grants.values().next().value?.walk?.baseVersion ?? null,
          startVersion,
          version,
          intervals: intervals.map((i: Json) => ({
            class: "situation",
            after: 0,
            mode: "whole",
            items: [],
            ...i,
          })),
          evidence: source === "crowd" ? null : evidence(at(now + 3600)),
          ...(next === undefined ? { done: { base: `base-${startVersion}` } } : { next }),
          ...more,
        },
        at(now),
      );
    },
    events(
      events: Json[],
      through: number,
      now: number,
      request = subscriber.askForEvents(source),
    ) {
      subscriber.take(
        request,
        {
          type: "EventsPage",
          ...head,
          ...about(request),
          after: request["after"] ?? null,
          through: { version: through, ordinal: 2147483647 },
          events,
          gaps: [],
          more: false,
        },
        at(now),
      );
    },
    erase(position: number, version: number, now: number) {
      const request = subscriber.askForErasures(source);
      subscriber.take(
        request,
        {
          type: "ControlsPage",
          ...head,
          ...about(request),
          controls: [{ at: { version, ordinal: 1 }, class: "situation", position }],
          through: { version, ordinal: 2147483647 },
          more: false,
        },
        at(now),
      );
    },
    /** A check that finds the source as it was, and may say that an erasure is to be read. */
    quiet(now: number, controls = false) {
      const request = subscriber.check();
      subscriber.take(
        request,
        {
          type: "ChecksAnswer",
          ...head,
          results: request["checks"].map((check: Json) => ({
            grant: check["grant"],
            status: "unchanged",
            controls,
            evidence: source === "crowd" ? null : evidence(at(now + 3600)),
          })),
        },
        at(now),
      );
    },
  };
}

const event = (version: number, position: number, record: Json, over: Json = {}): Json => ({
  at: { version, ordinal: 1 },
  position,
  class: "situation",
  id: record["id"],
  revision: 1,
  journalledAt: at(0),
  operation: "create",
  record,
  ...over,
});
/** The same record's end, which carries no body. */
const ending = (version: number, position: number, { id }: Json, over: Json = {}): Json => {
  const { record: _record, ...rest } = event(version, position, { id }, { operation: "delete" });
  return { ...rest, revision: 2, reason: "withdrawn", ...over };
};

describe("a report of the crowd", () => {
  const evidence = { state: "corroborated", confidenceScore: 0.9, routingEligible: true };
  const report = situation("crowd", "seen", { evidence });

  it("is its publisher's from creation to end, and steers no traffic here", () => {
    const { subscriber, grant, page, events } = talk("crowd");
    grant(0);
    page({ intervals: [{ through: 5, items: [{ at: 5, version: 1, record: report }] }] }, 0);
    events([event(1, 5, report)], 1, 0);
    expect(subscriber.holds(at(1))).toMatchObject([{ source: "crowd", id: report["id"] }]);
    for (const { raw } of subscriber.records(at(1)))
      expect(raw["evidence"]).toEqual({ ...evidence, routingEligible: false });
    page({ version: 2, intervals: [{ mode: "changes", through: 5, ends: [5] }] }, 60);
    events([ending(2, 5, report)], 2, 60);
    expect(subscriber.holds(at(61))).toEqual([]);
    expect(subscriber.events(at(61))).toMatchObject([
      {
        version: 1,
        position: 5,
        operation: "create",
        record: { evidence: { routingEligible: false } },
      },
      { version: 2, position: 5, operation: "delete", reason: "withdrawn", record: null },
    ]);
  });

  it.each([
    ["the name of its source", { id: "oc:situation:crowd:seen" }],
    ["another instance", { id: "oc:situation:c.example.org:seen" }],
    ["a relayed body", { provenance: { instanceId: "c.example.org" } }],
  ])("is refused under %s", (_what, over) => {
    const { subscriber, grant, page, events } = talk("crowd");
    grant(0);
    const other = situation("crowd", "seen", { evidence, ...over });
    const items = [{ at: 5, version: 1, record: other }];
    expect(() => page({ intervals: [{ through: 5, items }] }, 0)).toThrow(ProtocolError);
    expect(() => events([event(1, 5, other)], 1, 0)).toThrow(ProtocolError);
    expect(subscriber.happenings()).toEqual([]);
  });

  it.each([
    [undefined, "self_reported", 0],
    [undefined, "corroborated", 1],
    ["self_reported", "self_reported", 1],
    ["externally_resolved", "corroborated", 0],
    ["self_reported", "negated", 0],
  ])("is taken from a push by the evidence asked for (%s, %s)", (minEvidenceTier, state, shown) => {
    const { subscriber, grant, page } = talk("crowd", minEvidenceTier ? { minEvidenceTier } : {});
    grant(0);
    page({ intervals: [{ through: 0 }] }, 0);
    const record = situation("crowd", "pushed", { evidence: { ...evidence, state } });
    subscriber.pushed(
      {
        orderedItems: [
          {
            operation: "create",
            sourceId: "crowd",
            sourceEpoch: uuid(3),
            recordClass: "situation",
            recordId: record["id"],
            position: 9,
            version: 2,
            record,
          },
        ],
      },
      at(0),
    );
    expect(subscriber.holds(at(1))).toHaveLength(shown);
  });
});

it("lets history end 37 days after it happened, however often the grant is renewed", () => {
  const { subscriber, grant, page, events, quiet } = talk(ROADS);
  const old = situation(ROADS, "old");
  const late = situation(ROADS, "late");
  grant(0);
  page({ intervals: [{ through: 1, items: [{ at: 1, version: 1, record: old }] }] }, 0);
  events([event(1, 1, old)], 1, 0);
  for (let day = 3; day <= 36; day += 3) {
    grant(day * DAY);
    quiet(day * DAY);
  }
  events([event(2, 2, late, { journalledAt: at(36 * DAY) })], 2, 36 * DAY);
  const ids = (now: number) => subscriber.events(at(now)).map((e) => e.id.split(":").at(-1));
  quiet(37 * DAY);
  expect(ids(37 * DAY)).toEqual(["old", "late"]);
  expect(ids(37 * DAY + 1)).toEqual(["late"]);
  // The record itself still holds: only what happened to it is too old.
  expect(subscriber.holds(at(37 * DAY + 1))).toHaveLength(1);
});

describe("an erased record that others name", () => {
  const erased = situation(ROADS, "erased");
  const naming = situation(ROADS, "other", {
    relations: [{ relation: "related", ref: { class: "situation", id: erased["id"] } }],
  });
  const without = situation(ROADS, "other");
  const names = (subscriber: Subscriber, now: number) =>
    subscriber.events(at(now)).map((e) => [e.version, e.operation, e.id.split(":").at(-1)]);
  function caughtUp() {
    const talking = talk(ROADS);
    talking.grant(0);
    talking.page(
      { version: 3, intervals: [{ through: 9, items: [{ at: 1, version: 1, record: erased }] }] },
      0,
    );
    talking.events([event(1, 1, erased), event(2, 2, naming), ending(3, 2, naming)], 3, 0);
    expect(names(talking.subscriber, 1)).toEqual([
      [1, "create", "erased"],
      [2, "create", "other"],
      [3, "delete", "other"],
    ]);
    return talking;
  }

  const gaps = (subscriber: Subscriber, now: number) =>
    subscriber.gaps(at(now)).map((g) => [g["reason"], g["class"], g["after"], g["through"]]);
  const LAST = 2147483647;
  const lost = [["refused", "situation", { version: 2, ordinal: 0 }, { version: 2, ordinal: 1 }]];

  it("asks again for the history that named it, and ends with what a new reader is told", () => {
    const { subscriber, erase, events } = caughtUp();
    erase(1, 4, 10);
    expect(names(subscriber, 11)).toEqual([[3, "delete", "other"]]);
    // Its end names nothing. The event before it is a gap until it is told again.
    expect(gaps(subscriber, 11)).toEqual(lost);
    expect(subscriber.askForEvents(ROADS)["after"]).toEqual({ version: 2, ordinal: 0 });
    events([event(2, 2, without), ending(3, 2, without)], 4, 20);
    const fresh = talk(ROADS);
    fresh.grant(0);
    fresh.page({ version: 4, intervals: [{ through: 9 }] }, 20);
    fresh.events([event(2, 2, without), ending(3, 2, without)], 4, 20);
    const told = (one: Subscriber) =>
      one.events(at(21)).map(({ receivedAt: _receivedAt, ...rest }) => rest);
    expect(told(subscriber)).toEqual(told(fresh.subscriber));
    expect(JSON.stringify(told(subscriber))).not.toContain("erased");
    expect(gaps(subscriber, 21)).toEqual([]);
  });

  it("does not move past an event whose page was written before the erasure", () => {
    const talking = talk(ROADS);
    const { subscriber, grant, page, events, erase } = talking;
    grant(0);
    page(
      { version: 2, intervals: [{ through: 9, items: [{ at: 1, version: 1, record: erased }] }] },
      0,
    );
    events([event(1, 1, erased)], 1, 0);
    erase(1, 3, 10);
    // A page from before the erasure. What else it says is taken.
    const third = situation(ROADS, "third");
    events([event(2, 2, naming), event(3, 3, third)], 3, 11);
    expect(names(subscriber, 12)).toEqual([[3, "create", "third"]]);
    expect(gaps(subscriber, 12)).toEqual(lost);
    expect(subscriber.askForEvents(ROADS)["after"]).toEqual({ version: 2, ordinal: 0 });
    events([event(2, 2, without), event(3, 3, third)], 3, 13);
    expect(names(subscriber, 14)).toEqual([
      [2, "create", "other"],
      [3, "create", "third"],
    ]);
    expect(gaps(subscriber, 14)).toEqual([]);
  });

  it("leaves a gap and reads on when the event names it a second time", () => {
    const { subscriber, erase, events } = caughtUp();
    erase(1, 4, 10);
    events([event(2, 2, naming), ending(3, 2, naming)], 4, 20);
    expect(names(subscriber, 21)).toEqual([[3, "delete", "other"]]);
    expect(gaps(subscriber, 21)).toEqual(lost);
    expect(subscriber.askForEvents(ROADS)["after"]).toEqual({ version: 4, ordinal: LAST });
  });

  it("does not go back for what is past its own history", () => {
    const { subscriber, erase, grant, quiet } = caughtUp();
    for (let day = 3; day <= 36; day += 3) {
      grant(day * DAY);
      quiet(day * DAY);
    }
    grant(38 * DAY);
    quiet(38 * DAY);
    erase(1, 4, 38 * DAY);
    expect(subscriber.gaps(at(38 * DAY))).toEqual([]);
    expect(subscriber.askForEvents(ROADS)["after"]).toEqual({ version: 3, ordinal: LAST });
  });

  it("keeps its place when nothing else named it", () => {
    const talking = talk(ROADS);
    talking.grant(0);
    talking.page({ version: 2, intervals: [{ through: 9 }] }, 0);
    talking.events([event(1, 1, erased), event(2, 2, without)], 2, 0);
    talking.erase(1, 3, 10);
    expect(names(talking.subscriber, 11)).toEqual([[2, "create", "other"]]);
    expect(talking.subscriber.askForEvents(ROADS)["after"]).toEqual({
      version: 2,
      ordinal: 2147483647,
    });
  });
});

describe("a push that arrives while something is still to be read", () => {
  const [one, two, three] = ["one", "two", "three"].map((name) => situation(ROADS, name)) as [
    Json,
    Json,
    Json,
  ];
  const item = (place: number, version: number, record: Json) => ({ at: place, version, record });
  const entry = (operation: string, position: number, version: number, record: Json): Json => ({
    orderedItems: [
      {
        operation,
        sourceId: ROADS,
        sourceEpoch: uuid(3),
        recordClass: "situation",
        recordId: record["id"],
        position,
        version,
        ...(operation === "create" || operation === "update" ? { record } : {}),
      },
    ],
  });
  const headlines = (subscriber: Subscriber, now: number) =>
    subscriber.holds(at(now)).map((r) => r.says);
  function reading() {
    const talking = talk(ROADS);
    talking.grant(0);
    const items = [item(1, 1, one), item(2, 1, two), item(3, 1, three)];
    talking.page({ intervals: [{ through: 3, items }] }, 0);
    return talking;
  }

  it.each(["delete", "exit"])(
    "takes a %s at once while erasures wait, and no record",
    (operation) => {
      const { subscriber, quiet, erase, page } = reading();
      quiet(10, true);
      subscriber.pushed(entry(operation, 2, 2, two), at(10));
      subscriber.pushed(entry("create", 9, 3, situation(ROADS, "new")), at(10));
      expect(headlines(subscriber, 11)).toEqual(["one", "three"]);
      erase(1, 3, 12);
      expect(headlines(subscriber, 13)).toEqual(["three"]);
      // An older creation that was still on its way does not bring it back.
      subscriber.pushed(entry("create", 2, operation === "exit" ? 1 : 2, two), at(13));
      expect(headlines(subscriber, 13)).toEqual(["three"]);
      page({ version: 3, intervals: [{ mode: "changes", through: 3, ends: [1, 2] }] }, 14);
      expect(headlines(subscriber, 15)).toEqual(["three"]);
    },
  );

  it("takes an end that only a running walk would cover, and no record of it", () => {
    const { subscriber, page } = reading();
    // The walk began at version 2, which ended the third and changed the first.
    const changed = { ...one, headline: [{ lang: "en", text: "one, changed" }] };
    page(
      {
        version: 2,
        next: "b",
        intervals: [{ mode: "changes", through: 1, items: [item(1, 2, changed)] }],
      },
      10,
    );
    expect(headlines(subscriber, 11)).toEqual(["one, changed", "three", "two"]);
    subscriber.pushed(entry("delete", 3, 2, three), at(11));
    subscriber.pushed(entry("create", 9, 2, situation(ROADS, "new")), at(11));
    expect(headlines(subscriber, 11)).toEqual(["one, changed", "two"]);
    page({ version: 2, intervals: [{ mode: "changes", after: 1, through: 9, ends: [3] }] }, 12);
    expect(headlines(subscriber, 13)).toEqual(["one, changed", "two"]);
  });

  it("leaves an end alone that the last finished walk covered", () => {
    const { subscriber } = reading();
    subscriber.pushed(entry("delete", 2, 1, two), at(10));
    expect(headlines(subscriber, 11)).toEqual(["one", "three", "two"]);
  });
});

it("reads again what changed behind the page it had reached", () => {
  const { subscriber, grant, page } = talk(ROADS);
  grant(0);
  const first = situation(ROADS, "first");
  const second = situation(ROADS, "second");
  const item = (place: number, version: number, record: Json) => ({ at: place, version, record });
  page({ next: "two", intervals: [{ through: 1, items: [item(1, 1, first)] }] }, 0);
  expect(subscriber.holds(at(1))).toEqual([]);
  // The first changes while the second is being read: only its version says so.
  page(
    {
      startVersion: 1,
      version: 2,
      intervals: [{ after: 1, through: 2, items: [item(2, 1, second)] }],
    },
    2,
  );
  expect(subscriber.holds(at(3)).map((r) => r.says)).toEqual(["first", "second"]);
  expect(subscriber.check()["checks"][0].base).toBeUndefined();
  const request = subscriber.page(ROADS);
  expect(request).toMatchObject({ page: 1, base: "base-1" });
  const moved = { ...first, headline: [{ lang: "en", text: "first, changed" }] };
  page(
    { version: 2, intervals: [{ mode: "changes", through: 2, items: [item(1, 2, moved)] }] },
    4,
    request,
  );
  expect(subscriber.holds(at(5)).map((r) => r.says)).toEqual(["first, changed", "second"]);
  expect(subscriber.check()["checks"][0].base).toBe("base-2");
});

describe("a shape and an area", () => {
  const area = [4, 52, 5, 53];
  const ring = (w: number, s: number, e: number, n: number) => [
    [w, s],
    [e, s],
    [e, n],
    [w, n],
    [w, s],
  ];
  it.each<[string, unknown, boolean]>([
    ["a point on the edge", { type: "Point", coordinates: [4, 52.5] }, true],
    ["a point beside it", { type: "Point", coordinates: [3.999, 52.5] }, false],
    [
      "one point of several",
      {
        type: "MultiPoint",
        coordinates: [
          [1, 1],
          [4.5, 52.5],
        ],
      },
      true,
    ],
    [
      "a line through it with both ends outside",
      {
        type: "LineString",
        coordinates: [
          [3, 52.5],
          [6, 52.6],
        ],
      },
      true,
    ],
    [
      "a line around its corner, whose box meets it",
      {
        type: "LineString",
        coordinates: [
          [3.5, 52.5],
          [4.5, 53.6],
        ],
      },
      false,
    ],
    [
      "a bent line around it",
      {
        type: "LineString",
        coordinates: [
          [3, 51],
          [3, 54],
          [6, 54],
        ],
      },
      false,
    ],
    [
      "the second of two lines",
      {
        type: "MultiLineString",
        coordinates: [
          [
            [1, 1],
            [2, 2],
          ],
          [
            [4.5, 50],
            [4.5, 55],
          ],
        ],
      },
      true,
    ],
    ["a polygon around all of it", { type: "Polygon", coordinates: [ring(0, 50, 10, 55)] }, true],
    [
      "a polygon with all of it in a hole",
      { type: "Polygon", coordinates: [ring(0, 50, 10, 55), ring(3, 51, 6, 54)] },
      false,
    ],
    [
      "a hole that ends within it",
      { type: "Polygon", coordinates: [ring(0, 50, 10, 55), ring(3, 51, 4.5, 54)] },
      true,
    ],
    [
      "a polygon within it",
      { type: "MultiPolygon", coordinates: [[ring(4.4, 52.4, 4.6, 52.6)]] },
      true,
    ],
    [
      "a collection",
      { type: "GeometryCollection", geometries: [{ type: "Point", coordinates: [4.5, 52.5] }] },
      true,
    ],
    ["no place", null, false],
  ])("%s", (_what, geometry, meets) => {
    expect(meetsBox(geometry, area)).toBe(meets);
  });

  it("crosses the antimeridian where west is more than east", () => {
    const pacific = [170, -50, -170, -30];
    expect(meetsBox({ type: "Point", coordinates: [175, -40] }, pacific)).toBe(true);
    expect(meetsBox({ type: "Point", coordinates: [-175, -40] }, pacific)).toBe(true);
    expect(meetsBox({ type: "Point", coordinates: [0, -40] }, pacific)).toBe(false);
  });
});
