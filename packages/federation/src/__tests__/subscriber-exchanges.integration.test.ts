/**
 * Send the publisher's actual replies to two subscribers. Only the test driver
 * sees the SQL receiver. The independent reader builds its own requests and
 * predicts the visible records, history and progress from the messages alone:
 * whole bodies, versions and positions, receipts and both deadlines of each.
 */
import {
  eraseRecordWithOrigins,
  publishSources,
  tombstoneRecords,
  writeSnapshotIn,
} from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ControlsPage, CurrentPage, EventsPage, type Selection } from "../contract/index.js";
import {
  EVENT_BUDGET,
  PAGE_BUDGET,
  readControls,
  readCurrentPage,
  readEvents,
} from "../publish/index.js";
import {
  controlsRequest,
  landControlsPage,
  landEventsPage,
  landPushedPage,
  nextPageRequest,
  switchAuthority,
} from "../receive/index.js";
import { START } from "./exchange-vector.integration.js";
import { type Json, meetsBox, Subscriber, selectionName } from "./independent-consumer.js";
import {
  A,
  B,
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
  type Rec,
  receiverOf,
  registry,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";
import { setEvidence } from "./record-fixtures.integration.js";
import { seenBy } from "./subscriber-view.integration.js";
import { differences, expectedOf } from "./subscriber-view.js";

const clock = clockAt(START);
const area: Selection["area"] = [4.7, 52.2, 5.1, 52.5];
let a: Instance;
let b: Instance;

beforeAll(async () => {
  a = await startInstance(A, clock);
  b = await startInstance(B, clock);
}, 120_000);
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});
beforeEach(async () => {
  clock.now = START;
  await clear(a);
  await clear(b);
  await b.setClock(clock.now);
  await publishCatalogue(a);
});

function pair(selections: Selection[]) {
  const ctx = receiverOf(b, clock);
  const exchange = new Exchange(publisherOf(a, clock), ctx);
  let walk = "";
  const client = new Subscriber(B, A, selections, () => walk);
  const uses = new Set(selections.flatMap((s) => s.uses ?? ["display"]));
  const compare = async (label: string) => {
    const at = clock.now;
    await b.setClock(at);
    for (const use of uses) {
      expect(
        differences(expectedOf(client, at, use), await seenBy(b, at, use)),
        `${label}, for ${use}`,
      ).toEqual([]);
    }
    const grants = await exchange.grants(true);
    expect(grants, label).toHaveLength(client.grants.size);
    for (const held of grants) {
      const expected = client.grants.get(held.selection_hash)!;
      expect(held, label).toMatchObject({
        grant_id: expected.grant,
        generation: expected.generation,
        epoch: expected.epoch,
        state: expected.state === "ended" ? "closed" : expected.state,
        // A closed grant has no usable base. It can still receive erasures.
        ...(expected.state === "ended"
          ? {}
          : { base: expected.base ?? null, base_version: expected.baseVersion }),
        event_version: expected.eventsTo?.version ?? null,
        event_ordinal: expected.eventsTo?.ordinal ?? null,
        control_version: expected.controlsTo?.version ?? null,
        control_ordinal: expected.controlsTo?.ordinal ?? null,
        controls_pending: expected.controls === "check" ? null : expected.controls === "drain",
      });
      if (expected.controls !== "clear") {
        expect(await nextPageRequest(ctx, held), label).toBeUndefined();
        expect(() => client.page(expected.selection), label).toThrow(/controls/);
        expect(() => client.askForEvents(expected.selection), label).toThrow(/controls/);
      }
    }
  };

  const answer = async (label: string, request: Json, act: () => Promise<unknown>) => {
    const start = exchange.said.length;
    await act();
    const sent = exchange.said.slice(start);
    expect(sent, label).toHaveLength(1);
    expect(sent[0]!.request, label).toEqual(request);
    client.take(request, sent[0]!.answer, clock.now);
    await compare(label);
  };
  const page = async (
    label: string,
    selection: Selection,
    beforeLanding?: (page: CurrentPage) => Promise<void>,
    /** How many records a page may state, and whether more of the walk is left then. */
    { items = PAGE_BUDGET.items, more = false } = {},
  ) => {
    const grant = (await exchange.grants()).find(
      (g) => g.selection_hash === selectionName(selection),
    )!;
    const next = await nextPageRequest(ctx, grant);
    if (!next) throw new Error(label);
    // Each subscriber chooses the UUID of its own walk. Supply the same one here.
    walk = next.request.walk;
    const request = client.page(selection);
    expect(next.request, label).toEqual(request);
    const read = await readCurrentPage(exchange.publisher, B, next.request, {
      ...PAGE_BUDGET,
      items,
      ms: 60_000,
    });
    if (!read.ok) throw new Error(read.refusal.reason);
    const wire = JSON.parse(JSON.stringify(read.value.page)) as Rec;
    const current = await exchange.heard(CurrentPage.parse(wire));
    expect(current.done === undefined, label).toBe(more);
    await beforeLanding?.(current);
    expect(await exchange.land(next.grant, next.request, current), label).toMatchObject({
      status: "landed",
      refused: [],
      withheld: 0,
    });
    client.take(request, wire, clock.now);
    await compare(label);
    return current;
  };
  const controls = async (label: string, loseReply = false) => {
    const grant = await exchange.grant(EVENTS);
    const request = controlsRequest(ctx, grant);
    const asked = client.askForErasures(EVENTS);
    expect(request, label).toEqual(asked);
    const read = await readControls(exchange.publisher, B, request, 1);
    if (!read.ok) throw new Error(read.refusal.reason);
    if (loseReply) {
      clock.advance(10);
      await compare(label);
      expect(client.askForErasures(EVENTS)).toEqual(asked);
      return;
    }
    const wire = JSON.parse(JSON.stringify(read.value)) as Rec;
    const control = await exchange.heard(ControlsPage.parse(wire));
    expect(await landControlsPage(ctx, grant, request, control)).toMatchObject({
      status: "landed",
    });
    client.take(asked, wire, clock.now);
    await compare(label);
    return control;
  };
  /** One page of history, which both take or neither does. */
  const history = async (
    label: string,
    budget: { events: number },
    beforeLanding?: (page: EventsPage) => Promise<void>,
  ) => {
    const grant = await exchange.grant(EVENTS);
    const request = client.askForEvents(EVENTS);
    const read = await readEvents(exchange.publisher, B, request as never, {
      ...EVENT_BUDGET,
      ...budget,
      ms: 60_000,
    });
    if (!read.ok) throw new Error(read.refusal.reason);
    const wire = JSON.parse(JSON.stringify(read.value)) as Rec;
    const page = await exchange.heard(EventsPage.parse(wire));
    await beforeLanding?.(page);
    expect(await landEventsPage(ctx, grant, request as never, page), label).toMatchObject(
      beforeLanding ? { status: "stale" } : { status: "landed", refused: [] },
    );
    client.take(request, wire, clock.now);
    await compare(label);
    return page;
  };
  const push = async (label: string, message: Rec) => {
    expect(await landPushedPage(ctx, A, message), label).toMatchObject({ skipped: [] });
    client.pushed(message, clock.now);
    await compare(label);
  };
  return {
    exchange,
    client,
    compare,
    page,
    history,
    controls,
    push,
    ask: (label: string, wanted = selections) =>
      answer(label, client.askForGrants(wanted), () => exchange.ask(wanted)),
    check: (label: string) => answer(label, client.check(), () => exchange.check()),
    events: (label: string, source = EVENTS) =>
      answer(label, client.askForEvents(source), () => exchange.events(source)),
  };
}

/** The database dates a journal entry by its own clock. The test has one of its own. */
const journalled = () =>
  a.sql`UPDATE conditions.federation_outbox SET created_at = ${clock.now} WHERE created_at > ${clock.now}`;
const report = async (...situations: Rec[]) => {
  await poll(a, EVENTS, clock.now, { situations });
  await journalled();
};
const erase = (local: string) =>
  eraseRecordWithOrigins(
    a.sql,
    { class: "situation", id: `oc:situation:${EVENTS}:${local}` },
    { registry, instanceId: A, now: clock.advance(1) },
  );
/** Entries of the publisher's journal, as a webhook pushes them. */
const entries = async (operation: string, ...names: string[]): Promise<Rec> => {
  const rows = await a.sql<Rec[]>`
    SELECT o.source_id AS "sourceId", p.epoch::text AS "sourceEpoch", o.version::int AS version,
           o.ordinal, o.position::int AS position, o.operation, o.record_class AS "recordClass",
           o.record_id AS "recordId", o.snapshot AS record, o.tombstone_reason AS reason
      FROM conditions.federation_outbox o JOIN conditions.source_publication p USING (source_id)
     WHERE o.operation = ${operation}
       AND o.record_id = ANY(${names.map((name) => `oc:situation:${EVENTS}:${name}`)}::text[])
     ORDER BY o.version, o.ordinal`;
  expect(rows).toHaveLength(names.length);
  const orderedItems = rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null)),
  );
  return { orderedItems: JSON.parse(JSON.stringify(orderedItems)) as Rec[] };
};
const local = (id: string) => id.split(":").at(-1);
const historyOf = (client: Subscriber) =>
  client.events(clock.now).map((e) => [e.operation, local(e.id)]);

it("drains erasures before reusing retained history and replays only the newly permitted projection", async () => {
  const history: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, ask, check, page, events, controls } = pair([history]);
  await setPermissions(a.sql, EVENTS, { derive: "yes" });
  const derived = closure("derived", START);
  await poll(a, EVENTS, START, {
    situations: [
      closure("first", START),
      closure("second", START),
      closure("direct", START),
      { ...derived, provenance: { ...(derived["provenance"] as Rec), origin: "derived" } },
    ],
  });
  // This publisher has already lost the beginning of its journal.
  await a.sql`UPDATE conditions.source_publication SET event_floor = 1 WHERE source_id = ${EVENTS}`;
  await a.sql`UPDATE conditions.federation_outbox SET created_at = ${START}`;
  await ask("broad grant");
  await check("initial check");
  await page("baseline", history);
  await events("four creations and a retention gap");
  const names = () =>
    client
      .happenings(clock.now)
      .map(([, id]) => id.split(":").at(-1))
      .sort();
  expect(names()).toEqual(["derived", "direct", "first", "second"]);
  expect(client.gaps(clock.now).map((g) => g["reason"])).toEqual(["retention"]);
  const grant = client.grants.get(selectionName(history))!;
  const { epoch, generation, rightsDigest, eventsTo } = grant;
  for (const local of ["first", "second"]) {
    await eraseRecordWithOrigins(
      a.sql,
      { class: "situation", id: `oc:situation:${EVENTS}:${local}` },
      { registry, instanceId: A, now: clock.advance(1) },
    );
  }
  await check("pending controls hide history but identify no current record");
  expect(names()).toEqual([]);
  expect(client.holds(clock.now)).toHaveLength(4);
  await controls("short timeout leaves both cursors unchanged", true);
  expect(grant.controlsTo).toBeUndefined();
  expect((await controls("first control page"))?.more).toBe(true);
  expect(client.holds(clock.now)).toHaveLength(3);
  await check("still waiting for the last erasure");
  expect(names()).toEqual([]);
  await ask("release before draining the backlog", []);
  await ask("reacquire with one control still outstanding");
  expect(grant.controls).toBe("drain");
  expect(grant.eventsTo).toEqual(eventsTo);
  const last = await controls("last control page");
  expect(last?.more).toBe(false);
  expect(names()).toEqual([]);
  await page("repair after erasures", history);
  expect(names()).toEqual(["derived", "direct"]);
  await ask("ordinary release", []);
  await ask("same rights with retained history");
  expect(grant.generation).toBeGreaterThan(generation);
  expect(grant.controls).toBe("check");
  expect(grant.eventsTo).toEqual(eventsTo);
  await check("no outstanding controls");
  await page("reactivated history", history);
  expect(names()).toEqual(["derived", "direct"]);
  expect(client.gaps(clock.now)).toHaveLength(1);

  await setPermissions(a.sql, EVENTS, { derive: "no" });
  await ask("same epoch, direct records only");
  expect(grant.epoch).toBe(epoch);
  expect(grant.rightsDigest).not.toBe(rightsDigest);
  expect(grant.controlsTo).toEqual(last!.through);
  expect(grant.eventsTo).toBeUndefined();
  await check("the new projection needs an event replay");
  await page("direct baseline without old history", history);
  expect(client.holds(clock.now).map((r) => r.says)).toEqual(["direct"]);
  expect(names()).toEqual([]);
  expect(client.gaps(clock.now)).toEqual([]);
  await events("authorized event replay");
  expect(names()).toEqual(["direct"]);
  expect(
    client
      .gaps(clock.now)
      .map((g) => g["reason"])
      .sort(),
  ).toEqual(["retention", "unproven"]);
});

it("combines only same-use grants and stops a renewed speed at its fixed validity", async () => {
  const broad: Selection = {
    source: FLOW,
    coverage: { observation: "current" },
    properties: ["traffic.speed"],
  };
  const narrow = { ...broad, area };
  const alerts: Selection = { ...broad, uses: ["alerts"] };
  const { client, ask, page, compare } = pair([broad, narrow, alerts]);
  const short = "2026-10-01T10:03:00.000Z";
  const validUntil = "2026-10-01T10:05:00.000Z";
  const long = "2026-10-01T10:09:00.000Z";
  const reading = speed("one", 30, START);
  const publish = (expiresAt: string) =>
    poll(a, FLOW, clock.now, {
      observations: [{ ...reading, validUntil, freshness: { fetchedAt: START, expiresAt } }],
    });
  await publish(short);
  await ask("overlapping grants");
  await page("wide selection", broad);
  await page("same reading through the area", narrow);
  await page("alerts have their own deadline", alerts);
  const until = (use: string) => client.holds(clock.now, use).map((r) => [r.id, r.until]);
  expect(until("display")).toEqual([[reading["id"], short]]);
  clock.advance(60);
  await publish(long);
  const renewed = await page("narrow display renewal only", narrow);
  expect(renewed.intervals[0]?.renewals).toMatchObject([{ expiresAt: long }]);
  expect(until("display")).toEqual([[reading["id"], validUntil]]);
  expect(until("alerts")).toEqual([[reading["id"], short]]);
  clock.now = short;
  await compare("the other memberships lapse");
  expect(until("alerts")).toEqual([]);
  expect(until("display")).toEqual([[reading["id"], validUntil]]);
  clock.now = validUntil;
  await compare("fixed validity ends before renewed freshness");
  expect(until("display")).toEqual([]);
});

it("waits for all replacement selections and ignores a reset redelivered after repair", async () => {
  const broad: Selection = { source: EVENTS, coverage: { situation: "current" } };
  const narrow = { ...broad, area };
  const { client, ask, page, push, check } = pair([broad, narrow]);
  const fixed = closure("fixed", START);
  const moving = closure("moving", START);
  await poll(a, EVENTS, START, { situations: [fixed, moving] });
  await publishCatalogue(b);
  await poll(b, EVENTS, START, { situations: [closure("local", START)] });
  await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: START });
  const origin = () => b.sql`SELECT conditions.source_is_received(${EVENTS}) AS received`;
  client.beginHandover(EVENTS);
  await ask("replace local display");
  await page("late broad page", broad, async (old) => {
    const item = old.intervals
      .flatMap((i) => i.items)
      .find((i) => i.record["id"] === moving["id"])!;
    await poll(a, EVENTS, clock.advance(5), {
      situations: [fixed, closure("moving", clock.now, { lon: 6 })],
    });
    await push("exit before the old broad page", {
      orderedItems: [
        {
          operation: "exit",
          sourceId: EVENTS,
          sourceEpoch: old.epoch,
          recordClass: "situation",
          recordId: moving["id"],
          position: item.at,
          version: old.version + 1,
        },
      ],
    });
    await page("narrow sibling sees only the fixed closure", narrow);
  });
  expect(client.holds(clock.now)).toEqual([]);
  expect(await origin()).toEqual([{ received: false }]);
  await check("the broad base still owes an overlap");
  await page("the overlap completes handover", broad);
  expect(await origin()).toEqual([{ received: true }]);
  const names = () => client.holds(clock.now).map((r) => r.says);
  expect(names()).toEqual(["fixed", "moving"]);
  const reset = {
    epoch: client.history!.epoch,
    highWaterMark: "7316.44",
    orderedItems: [],
    gap: { reason: "restricted", reset: true, scope: "a".repeat(64), classes: ["situation"] },
  };
  await push("first reset", reset);
  expect(names()).toEqual([]);
  await page("repair broad selection", broad);
  await page("repair narrow selection", narrow);
  await push("retry after a lost acknowledgement", reset);
  expect(names()).toEqual(["fixed", "moving"]);
  await push("later reset", { ...reset, highWaterMark: "7316.45" });
  expect(names()).toEqual([]);
});

it("names a crowd report after its publisher from its creation to its end", async () => {
  const crowd: Selection = { source: "crowd", coverage: { situation: "events" } };
  const id = `oc:situation:${A}:seen`;
  const draft = closure("seen", START);
  const write = (act: Parameters<typeof publishSources>[2]) =>
    publishSources(a.sql, ["crowd"], act);
  await write((publication) =>
    writeSnapshotIn(
      publication,
      "crowd",
      {
        situations: [
          {
            ...draft,
            id,
            provenance: {
              ...(draft["provenance"] as Rec),
              sourceId: "crowd",
              origin: "crowd",
              privacy: { class: "crowd_pseudonym" },
            },
          },
        ],
      },
      { registry, instanceId: A, now: START, complete: false },
    ),
  );
  await setEvidence(a.sql, id, "corroborated", 3, "2026-10-01T10:30:00.000Z");
  await journalled();
  const { client, ask, check, page, events, compare } = pair([crowd]);
  await ask("the crowd of one instance");
  await page("a corroborated report", crowd);
  await events("its creation", "crowd");
  expect(client.records(clock.now)).toMatchObject([
    {
      id,
      until: "2026-10-01T10:30:00.000Z",
      raw: { evidence: { state: "corroborated", routingEligible: false } },
    },
  ]);
  clock.advance(60);
  await write((publication) =>
    tombstoneRecords(publication, "crowd", "situation", [id], "withdrawn", {
      registry,
      now: clock.now,
    }),
  );
  await journalled();
  await check("the report was withdrawn");
  await page("no report", crowd);
  await events("its end", "crowd");
  expect(client.holds(clock.now)).toEqual([]);
  expect(client.events(clock.now)).toMatchObject([
    { operation: "create", class: "situation", id, record: { id } },
    { operation: "delete", class: "situation", id, reason: "withdrawn", record: null },
  ]);
  clock.advance(1800);
  await compare("past the lifetime of the report");
});

it("ends history 37 days after it happened while renewals keep the grant and its projection", async () => {
  const DAY = 86_400;
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, ask, check, page, events, compare } = pair([selection]);
  const old = closure("old", START);
  await report(old);
  await ask("first grant");
  await page("baseline", selection);
  await events("one creation");
  const grant = client.grants.get(selectionName(selection))!;
  const { epoch, generation, projection, rightsDigest } = grant;
  const until = grant.until;
  const day = async (situations: Rec[], days: number) => {
    clock.now = new Date(Date.parse(START) + days * DAY * 1000).toISOString();
    await report(...situations);
    await ask(`renewed on day ${days}`);
    await check(`checked on day ${days}`);
  };
  for (let days = 3; days <= 33; days += 3) await day([old], days);
  const late = closure("late", START);
  await day([old, late], 36);
  await page("a second situation", selection);
  await events("its creation");
  await day([old, late], 37);
  expect(grant.until).toBeGreaterThan(until + 30 * DAY * 1000);
  expect(grant).toMatchObject({ epoch, generation, projection, rightsDigest });
  expect(historyOf(client)).toEqual([
    ["create", "old"],
    ["create", "late"],
  ]);
  clock.advance(1);
  await compare("one second past 37 days");
  expect(historyOf(client)).toEqual([["create", "late"]]);
  expect(client.holds(clock.now).map((r) => r.says)).toEqual(["late", "old"]);
});

it("reads again what changed behind the page it had reached", async () => {
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, ask, check, page, events } = pair([selection]);
  const first = (name: string) => closure(name, START);
  await report(first("one"), first("two"), first("three"), first("five"));
  await ask("a source of several pages");
  await page("the first page", selection, undefined, { items: 1, more: true });
  expect(client.holds(clock.now)).toEqual([]);
  // One the walk has passed changes, one before it ends, and another is added past its fence.
  clock.advance(5);
  await report(
    closure("one", START, { headline: [{ lang: "en", text: "one, changed" }] }),
    first("three"),
    first("five"),
    first("four"),
  );
  await page("the second page", selection, undefined, { items: 1, more: true });
  const last = await page("the last page", selection, undefined, { items: 1 });
  expect(last.version).toBeGreaterThan(last.startVersion);
  expect(client.holds(clock.now).map((r) => r.says)).toEqual(["five", "one", "three"]);
  await page("what changed meanwhile", selection);
  expect(client.holds(clock.now).map((r) => r.says)).toEqual([
    "five",
    "four",
    "one, changed",
    "three",
  ]);
  await events("the changes in order");
  expect(historyOf(client)).toHaveLength(7);
  expect(historyOf(client).slice(4)).toEqual(
    expect.arrayContaining([
      ["update", "one"],
      ["delete", "two"],
      ["create", "four"],
    ]),
  );
  await check("nothing is left to read");
});

it("drops a page of history that an erasure overtook and reads on from the last one", async () => {
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, ask, check, page, history, controls } = pair([selection]);
  const names = ["one", "two", "three", "four", "five"];
  await report(...names.map((name) => closure(name, START)));
  await ask("five situations");
  await page("all of them", selection);
  expect((await history("the first two events", { events: 2 })).more).toBe(true);
  // One whose creation was read already, and one whose creation is on its way.
  await history("a page the erasures overtake", { events: 2 }, async () => {
    await erase("one");
    await erase("three");
    await check("two erasures are waiting");
    expect(client.events(clock.now)).toEqual([]);
    await controls("the first erasure");
    await controls("the second erasure");
  });
  expect(historyOf(client)).toEqual([["create", "two"]]);
  await page("what is left", selection);
  while ((await history("the rest", { events: 1 })).more);
  expect(historyOf(client)).toEqual([
    ["create", "two"],
    ["create", "four"],
    ["create", "five"],
  ]);
  expect(JSON.stringify(client.events(clock.now))).not.toMatch(/"(one|three)"/);
});

it("keeps the events of others that named an erased record, as a new reader is told them", async () => {
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, exchange, ask, check, page, controls, events } = pair([selection]);
  const relations = [
    { relation: "related", ref: { class: "situation", id: `oc:situation:${EVENTS}:base` } },
  ];
  const base = closure("base", START);
  const ended = closure("ended", START, { relations });
  const live = closure("live", START, { relations });
  await report(base, ended, live);
  clock.advance(60);
  await report(base, live);
  await ask("three situations, one of which ended");
  await page("the two that are left", selection);
  await events("their history");
  const whole = [
    ["create", "base"],
    ["create", "ended"],
    ["create", "live"],
    ["delete", "ended"],
  ];
  expect(historyOf(client)).toEqual(expect.arrayContaining(whole));
  expect(historyOf(client)).toHaveLength(whole.length);

  await erase("base");
  await check("an erasure is waiting");
  await controls("what it was");
  // Each keeps its place and loses only the reference. Nothing of it is told again.
  const others = whole.filter(([, name]) => name !== "base");
  expect(historyOf(client)).toEqual(expect.arrayContaining(others));
  expect(historyOf(client)).toHaveLength(others.length);
  expect(client.gaps(clock.now)).toEqual([]);
  await page("the one that is left, without the reference", selection);
  const told = exchange.said.length;
  await events("nothing new");
  const later = exchange.said
    .slice(told)
    .flatMap(({ answer }) => (answer["events"] ?? []) as Json[]);
  expect(later.filter(({ operation }) => operation === "create")).toEqual([]);
  // A third reader, with nothing but what the publisher says now, sets what is expected.
  const fresh = new Subscriber(B, A, [selection], () => crypto.randomUUID());
  const read = async (reader: Subscriber) => {
    const request = reader.askForEvents(EVENTS);
    const page = await readEvents(exchange.publisher, B, request as never);
    if (!page.ok) throw new Error(page.refusal.reason);
    reader.take(request, JSON.parse(JSON.stringify(page.value)) as Json, clock.now);
  };
  const granted = exchange.said.find(({ answer }) => answer["type"] === "GrantsAnswer")!;
  fresh.take(fresh.askForGrants(), granted.answer, clock.now);
  const current = fresh.page(EVENTS);
  const now = await readCurrentPage(exchange.publisher, B, current as never);
  if (!now.ok) throw new Error(now.refusal.reason);
  fresh.take(current, JSON.parse(JSON.stringify(now.value.page)) as Json, clock.now);
  await read(fresh);
  expect(historyOf(fresh)).toEqual(
    expect.arrayContaining([
      ["create", "ended"],
      ["create", "live"],
      ["delete", "ended"],
    ]),
  );
  const seen = await seenBy(b, clock.now);
  expect(JSON.stringify(seen)).not.toContain(":base");
  const contents = ({ events }: { events: { receivedAt: unknown }[] }) =>
    events.map(({ receivedAt: _receivedAt, ...event }) => event);
  expect(contents(seen)).toEqual(contents(expectedOf(fresh, clock.now)));
  expect(seen.gaps).toEqual(fresh.gaps(clock.now));
});

it("takes a pushed end at once while erasures or a walk are still to be read", async () => {
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" } };
  const { client, ask, check, page, controls, push } = pair([selection]);
  const names = ["one", "two", "three", "four"];
  const some = (...wanted: string[]) => wanted.map((name) => closure(name, START));
  const shown = () => client.holds(clock.now).map((r) => r.says);
  await report(...some(...names));
  await ask("four situations");
  await page("all of them", selection);

  // An erasure is announced and not read yet. Meanwhile one ends and another begins.
  await erase("one");
  await check("an erasure is waiting");
  clock.advance(5);
  await report(...some("two", "three", "five"));
  await push("a beginning waits for it", await entries("create", "five"));
  expect(shown()).toEqual(["four", "one", "three", "two"]);
  await push("an end does not", await entries("delete", "four"));
  expect(shown()).toEqual(["one", "three", "two"]);
  await push("nor does a delayed creation undo it", await entries("create", "four"));
  await controls("the erasure");
  await push("still not", await entries("create", "four"));
  expect(shown()).toEqual(["three", "two"]);

  await page("the one that had to wait", selection);
  expect(shown()).toEqual(["five", "three", "two"]);

  // A walk begins after the next end and has not come to it. It may have to wait a while yet.
  clock.advance(5);
  const changed = (name: string) =>
    closure(name, START, { headline: [{ lang: "en", text: `${name}, changed` }] });
  await report(changed("two"), changed("three"));
  await page("the first page", selection, undefined, { items: 1, more: true });
  expect(shown()).toEqual(["five", "three", "two, changed"]);
  await push("the end that it will cover", await entries("delete", "five"));
  expect(shown()).toEqual(["three", "two, changed"]);
  await page("the rest", selection);
  expect(shown()).toEqual(["three, changed", "two, changed"]);
  await check("nothing is left to read");
});

it("holds shapes of every kind against the area, in a page stated whole and in a push", async () => {
  const selection: Selection = { source: EVENTS, coverage: { situation: "events" }, area };
  const [w, s, e, n] = area as [number, number, number, number];
  const at = (type: string, coordinates: unknown) => ({
    location: {
      geometry: { type, coordinates },
      extent: type.endsWith("Polygon") ? "area" : type.endsWith("Point") ? "point" : "linear",
      geometryOrigin: "source",
      fuzziness: "exact",
    },
  });
  const ring = (d: number) => [
    [w - d, s - d],
    [e + d, s - d],
    [e + d, n + d],
    [w - d, n + d],
    [w - d, s - d],
  ];
  const through = at("LineString", [
    [w - 1, 52.3],
    [e + 1, 52.4],
  ]);
  // Its box holds the whole area, and the line goes around it.
  const around = at("LineString", [
    [w - 1, s - 1],
    [w - 1, n + 1],
    [e + 1, n + 1],
  ]);
  const shapes: Record<string, ReturnType<typeof at>> = {
    around,
    beside: at("Point", [e + 0.1, 52.3]),
    edge: at("Point", [e, n]),
    hole: at("Polygon", [ring(1), ring(0.1)]),
    surrounds: at("Polygon", [ring(1)]),
    through,
  };
  const drafts = (over: typeof shapes = {}) =>
    Object.entries({ ...shapes, ...over }).map(([name, shape]) => closure(name, START, shape));
  const inArea = (over: typeof shapes = {}) =>
    Object.entries({ ...shapes, ...over })
      .filter(([, shape]) => meetsBox(shape.location.geometry, area!))
      .map(([name]) => name)
      .sort();
  const { client, ask, check, page, events, push } = pair([selection]);
  const names = () => client.holds(clock.now).map((r) => r.says);
  await report(...drafts());
  await ask("an area");
  await page("six shapes", selection);
  await events("those that meet it");
  expect(inArea()).toEqual(["edge", "surrounds", "through"]);
  expect(names()).toEqual(inArea());

  // Its box still meets the area. Only the shape says that it left, so the publisher tells an end.
  clock.advance(60);
  await report(...drafts({ surrounds: around }));
  await check("one of them goes around the area now");
  const ended = await page("without the one that left", selection);
  expect(ended.intervals).toMatchObject([{ mode: "changes", items: [] }]);
  expect(ended.intervals[0]?.ends).toHaveLength(1);
  await events("that it left");
  expect(names()).toEqual(["edge", "through"]);
  expect(historyOf(client).at(-1)).toEqual(["exit", "surrounds"]);

  // Nothing in the row says where the line was, so the publisher states the stretch whole.
  const gone = { surrounds: around, through: shapes["beside"]! };
  clock.advance(60);
  await report(...drafts(gone));
  await check("another moved away");
  const whole = await page("without the line that moved", selection);
  expect(whole.intervals.map((i) => i.mode)).toEqual(["whole"]);
  await events("that it moved");
  expect(names()).toEqual(inArea(gone));
  expect(names()).toEqual(["edge"]);
  expect(historyOf(client).at(-1)).toEqual(["exit", "through"]);

  // Two at once by push: the one that only surrounds the area with its box is not taken.
  clock.advance(60);
  await report(...drafts({ ...gone, outside: around, inside: through }));
  await push("two new lines", await entries("create", "outside", "inside"));
  expect(names()).toEqual(["edge", "inside"]);
  await check("the push is ahead of the base");
  await page("the same by a page", selection);
  expect(names()).toEqual(["edge", "inside"]);
});
