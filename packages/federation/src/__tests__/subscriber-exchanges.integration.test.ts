/**
 * Send the publisher's actual replies to two subscribers. Only the test driver
 * sees the SQL receiver. The independent reader builds its own requests and
 * predicts the visible records, history and progress from the messages alone.
 */
import { eraseRecordWithOrigins } from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { ControlsPage, CurrentPage, type Selection } from "../contract/index.js";
import { readControls, readCurrentPage } from "../publish/index.js";
import {
  controlsRequest,
  landControlsPage,
  landPushedPage,
  nextPageRequest,
  switchAuthority,
} from "../receive/index.js";
import { holds, START } from "./exchange-vector.integration.js";
import { type Json, Subscriber, selectionName } from "./independent-consumer.js";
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
      expect(await holds(b, at, use), label).toEqual(client.holds(at, use));
      const events = await b.sql`
        SELECT operation, record_id FROM conditions.peer_events(${at}, ${use}) ORDER BY version, ordinal`;
      expect(
        events.map((e) => [e["operation"], e["record_id"]]),
        label,
      ).toEqual(client.happenings(at, use));
      const gaps = await b.sql`
        SELECT jsonb_strip_nulls(jsonb_build_object('reason', reason, 'class', NULLIF(class, ''),
          'after', jsonb_build_object('version', after_version, 'ordinal', after_ordinal),
          'through', jsonb_build_object('version', through_version, 'ordinal', through_ordinal))) AS gap
        FROM conditions.peer_event_gaps(${at}, ${use}) ORDER BY after_version, after_ordinal`;
      const expected = client
        .gaps(at, use)
        .sort(
          (x, y) =>
            x["after"].version - y["after"].version || x["after"].ordinal - y["after"].ordinal,
        );
      expect(
        gaps.map((row) => row["gap"]),
        label,
      ).toEqual(expected);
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
    const read = await readCurrentPage(exchange.publisher, B, next.request);
    if (!read.ok) throw new Error(read.refusal.reason);
    const wire = JSON.parse(JSON.stringify(read.value.page)) as Rec;
    const current = await exchange.heard(CurrentPage.parse(wire));
    expect(current.done, label).toBeDefined();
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
  const push = async (label: string, message: Rec) => {
    expect(await landPushedPage(ctx, A, message), label).toMatchObject({ skipped: [] });
    client.pushed(message, clock.now);
    await compare(label);
  };
  return {
    client,
    compare,
    page,
    controls,
    push,
    ask: (label: string, wanted = selections) =>
      answer(label, client.askForGrants(wanted), () => exchange.ask(wanted)),
    check: (label: string) => answer(label, client.check(), () => exchange.check()),
    events: (label: string) =>
      answer(label, client.askForEvents(EVENTS), () => exchange.events(EVENTS)),
  };
}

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
