import { listSituations, type QueryRunner } from "@openconditions/core";
import { publishSources, tombstoneRecords } from "@openconditions/storage";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { generateInstanceKey } from "../keys.js";
import { readOutbox, wirePage } from "../outbox.js";
import { readChecks } from "../publish/index.js";
import { deliverWebhook } from "../push.js";
import { checksRequest, landPushedPage, switchAuthority, takeChecks } from "../receive/index.js";
import {
  createSubscription,
  deleteSubscription,
  getSubscription,
  updateSubscription,
} from "../subscriptions.js";
import {
  A,
  B,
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
 * What a peer pushes, landed under the grants held of it: earlier than the
 * walk would bring it, and never with a say of its own.
 */
const START = "2026-10-01T10:00:00.000Z";
const AMSTERDAM: Selection = {
  source: EVENTS,
  coverage: { situation: "current" },
  area: [4.7, 52.2, 5.1, 52.5],
};
const clock = clockAt(START);
let a: Instance;
let b: Instance;
let exchange: Exchange;

const id = (local: string) => `oc:situation:${EVENTS}:${local}`;

/** The journalled entries after a version, as a pushed page carries them. */
async function pushed(after = 0) {
  const rows = await a.sql<Record<string, unknown>[]>`
    SELECT o.source_id AS "sourceId", p.epoch::text AS "sourceEpoch", o.version::int AS version,
           o.ordinal, o.position::int AS position, o.operation, o.record_class AS "recordClass",
           o.record_id AS "recordId", o.tombstone_reason AS reason, o.snapshot AS record
      FROM conditions.federation_outbox o
      JOIN conditions.source_publication p USING (source_id)
     WHERE o.version > ${after} ORDER BY o.version, o.ordinal`;
  return {
    orderedItems: rows.map(({ reason, record, recordId, ...entry }) =>
      entry["operation"] === "erase"
        ? entry
        : { ...entry, recordId, ...(entry["operation"] === "delete" ? { reason } : { record }) },
    ),
  };
}

const push = async (page: unknown) => landPushedPage(receiverOf(b, clock), A, page);
const held = async () => [...(await shown(b, "situation", clock.now)).keys()].sort();

const end = (local: string, reason: string) =>
  publishSources(a.sql, [EVENTS], (publication) =>
    tombstoneRecords(publication, EVENTS, "situation", [id(local)], reason, {
      registry,
      now: clock.now,
    }),
  );

beforeAll(async () => {
  a = await startInstance(A, clock, { isolatedJournal: true });
  b = await startInstance(B, clock);
}, 120_000);

afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});

beforeEach(async () => {
  clock.now = START;
  await Promise.all([clear(a), clear(b)]);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await poll(a, EVENTS, clock.now, { situations: [closure("n1", clock.now)] });
  await exchange.ask([AMSTERDAM]);
});

it("lands nothing before the source was read whole", async () => {
  expect(await push(await pushed())).toEqual({ landed: 0, unused: 1, skipped: [] });
  expect(await held()).toEqual([]);
});

async function webhook(kinds = ["incident"]) {
  const subscription = await createSubscription(
    a.sql,
    B,
    {
      deliveryMode: "webhook",
      inboxUrl: `https://${B}/peer/inbox`,
      priorityOnly: true,
      filter: { classes: ["situation"], kinds },
    },
    clock.now,
  );
  const signingKey = await generateInstanceKey(clock.now);
  const posts: string[] = [];
  const current = async () => (await getSubscription(a.sql, subscription.id, clock.now))!;
  const deliver = async (sources: string[], status = 200) =>
    deliverWebhook(a.sql, await current(), {
      signingKey,
      partOf: `https://${A}/peer/outbox`,
      now: clock.now,
      findPeer: () => ({
        instanceId: B,
        actorUrl: `https://${B}/actor`,
        trustTier: 1,
        pinnedKeys: [],
        offer: { sources },
      }),
      fetchImpl: (async (_url, init) => {
        const body = String(init!.body);
        posts.push(body);
        await push(JSON.parse(body));
        return new Response(null, { status });
      }) as typeof fetch,
    });
  return { current, deliver, posts };
}

it("skips unoffered closures and retries a real withdrawal without restarting readings", async () => {
  const readings: Selection = {
    source: FLOW,
    coverage: { feature: "current", observation: "current" },
    properties: ["traffic.speed"],
  };
  await poll(a, FLOW, clock.now, {
    features: [site("s1", clock.now)],
    observations: [speed("s1", 80, clock.now)],
  });
  await exchange.ask([readings]);
  await exchange.walk(FLOW);
  const before = await exchange.grant(FLOW);
  const visible = await shown(b, "observation", clock.now);
  expect(visible.size).toBe(1);
  const { current, deliver, posts } = await webhook();
  const change = async (name: string) => {
    clock.advance(5);
    await poll(a, EVENTS, clock.now, { situations: [closure(name, clock.now)] });
  };
  for (const name of ["never", "still-excluded"]) {
    await change(name);
    expect(await deliver([FLOW])).toMatchObject({ status: "empty" });
    expect((await exchange.check()).due.filter(({ ref }) => ref === before.ref)).toEqual([]);
  }
  expect(posts).toEqual([]);
  await exchange.ask([readings, AMSTERDAM]);
  await exchange.walk(EVENTS);
  await change("offered");
  expect(await deliver([FLOW, EVENTS])).toMatchObject({ status: "delivered" });
  expect(await held()).toContain(id("offered"));
  const cursor = (await current()).cursor;
  expect(await deliver([FLOW], 500)).toMatchObject({ status: "failed" });
  expect(await held()).toEqual([]);
  expect((await current()).cursor).toBe(cursor);
  expect(JSON.parse(posts[1]!)).toMatchObject({
    orderedItems: [],
    gap: { reason: "restricted", reset: true, classes: ["situation"] },
  });
  expect(posts[1]).not.toContain(EVENTS);
  expect(await deliver([FLOW])).toMatchObject({ status: "delivered", delivered: 0 });
  expect(posts[2]).toBe(posts[1]);
  await change("excluded-again");
  expect(await deliver([FLOW])).toMatchObject({ status: "empty" });
  expect(await shown(b, "observation", clock.now)).toEqual(visible);
  expect(await exchange.grant(FLOW)).toMatchObject({
    state: "current",
    baseline: before.baseline,
    base: before.base,
  });
  expect(
    exchange.said.filter(
      ({ request }) => request["type"] === "CurrentRequest" && request["grant"] === before.grant_id,
    ),
  ).toHaveLength(1);
});

async function publishOtherClosure() {
  const other = closure("outside", clock.now);
  await poll(a, FLOW, clock.now, {
    situations: [
      {
        ...other,
        id: `oc:situation:${FLOW}:outside`,
        provenance: { ...(other["provenance"] as object), sourceId: FLOW },
      },
    ],
  });
}

it("keeps a repaired same-class grant across a lost acknowledgement, restart and lease replacement", async () => {
  await publishOtherClosure();
  await exchange.ask([AMSTERDAM, { source: FLOW, coverage: { situation: "current" } }]);
  await exchange.walk(EVENTS);
  await exchange.walk(FLOW);
  expect(await held()).toEqual([id("n1"), `oc:situation:${FLOW}:outside`]);
  const before = await exchange.grant(EVENTS);
  const hook = await webhook(["incident", "roadworks"]);
  expect(await hook.deliver([FLOW, EVENTS])).toMatchObject({ status: "delivered" });
  // Only FLOW leaves the offer. The reset names no source, so EVENTS must refresh once.
  expect(await hook.deliver([EVENTS], 500)).toMatchObject({ status: "failed" });
  const reset = JSON.parse(hook.posts[1]!);
  expect(reset).toMatchObject({ orderedItems: [], gap: { reset: true, reason: "restricted" } });
  expect(await held()).toEqual([]);
  expect(await exchange.grant(EVENTS)).toMatchObject({
    state: "pending",
    baseline: before.baseline + 1,
    base: null,
  });
  await exchange.ask([AMSTERDAM]);
  await exchange.round();
  const repaired = await exchange.grant(EVENTS);
  expect(repaired.state).toBe("current");
  expect(await held()).toEqual([id("n1")]);

  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  const lease = await hook.current();
  await updateSubscription(a.sql, lease, {}, clock.now);
  expect(await hook.deliver([EVENTS])).toMatchObject({ status: "delivered", delivered: 0 });
  expect(hook.posts[2]).toBe(hook.posts[1]);
  expect(await exchange.grant(EVENTS)).toEqual(repaired);
  expect(await exchange.round()).toEqual([]);
  expect(exchange.said.some(({ request }) => request["type"] === "CurrentRequest")).toBe(false);

  // A new lease starts at zero. The same reset can follow different entries.
  const pending = await exchange.fetchPage(EVENTS);
  if (!pending.answer.ok) throw new Error("expected current page");
  await deleteSubscription(a.sql, lease.id);
  const again = await webhook(["roadworks", "incident"]);
  expect(await again.deliver([EVENTS])).toMatchObject({ status: "delivered", delivered: 1 });
  expect(JSON.parse(again.posts[0]!)).toMatchObject({
    highWaterMark: reset.highWaterMark,
    gap: reset.gap,
  });
  expect((await exchange.grant(EVENTS)).walk).toEqual(pending.held.walk);
  expect(await exchange.land(pending.held, pending.request, pending.answer.value)).toMatchObject({
    status: "landed",
    done: true,
  });

  // A later withdrawal in the same scope still applies. A delayed older one cannot rewind it.
  await again.deliver([FLOW, EVENTS]);
  expect(await again.deliver([EVENTS])).toMatchObject({ status: "delivered", delivered: 0 });
  expect(await exchange.grant(EVENTS)).toMatchObject({
    state: "pending",
    baseline: repaired.baseline + 1,
  });
  await exchange.round();
  const latest = await exchange.grant(EVENTS);
  await push(reset);
  expect(await exchange.grant(EVENTS)).toEqual(latest);
  expect(await held()).toEqual([id("n1")]);

  // Another filter on the same inbox is a distinct subscription scope, even at the same cursor.
  await deleteSubscription(a.sql, (await again.current()).id);
  const changed = await webhook(["incident"]);
  expect(await changed.deliver([EVENTS])).toMatchObject({ status: "delivered" });
  expect(JSON.parse(changed.posts[0]!).highWaterMark).toBe(
    JSON.parse(again.posts[1]!).highWaterMark,
  );
  expect(await held()).toEqual([]);
});

it("keeps a withheld entry's reset cursor when unrelated traffic arrives before retry", async () => {
  const hook = await webhook();
  await a.sql`UPDATE conditions.source_publication SET pending=true WHERE source_id=${EVENTS}`;
  expect(await hook.deliver([EVENTS], 500)).toMatchObject({ status: "failed" });
  const reset = JSON.parse(hook.posts[0]!);
  expect(reset.gap).toMatchObject({ reset: true, reason: "restricted" });
  await publishOtherClosure();
  expect(await hook.deliver([EVENTS])).toMatchObject({
    status: "delivered",
    advancedTo: reset.highWaterMark,
  });
  expect(await hook.deliver([EVENTS])).toMatchObject({ status: "empty" });
  expect((await hook.current()).cursor).not.toBe(reset.highWaterMark);
});

it("shows a change and an end at once, and only once", async () => {
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(120), {
    situations: [
      closure("n1", clock.now, { headline: [{ lang: "en", text: "changed" }] }),
      closure("n2", clock.now),
      // Outside the area of the grant.
      closure("n3", clock.now, { lon: 5.9 }),
    ],
  });
  const page = await pushed(base);
  expect(await push(page)).toEqual({ landed: 2, unused: 1, skipped: [] });
  expect(await held()).toEqual([id("n1"), id("n2")]);
  expect(await push(page)).toEqual({ landed: 0, unused: 3, skipped: [] });

  const before = (await pushed()).orderedItems.length;
  await end("n1", "cancelled");
  const ended = { orderedItems: (await pushed()).orderedItems.slice(before) };
  expect(await push(ended)).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await held()).toEqual([id("n2")]);
  // The change it overtook arrives late and reopens nothing the walk will not state itself.
  await exchange.round();
  expect(await held()).toEqual([id("n2")]);
});

it.each(["apart", "together"] as const)(
  "ends a closure its webhook cancels while the erasures wait, told %s",
  async (told) => {
    const all = (headline: string) => [
      closure("n1", clock.now),
      closure("n2", clock.now, { headline: [{ lang: "en", text: headline }] }),
      closure("gone", clock.now),
    ];
    await poll(a, EVENTS, clock.advance(5), { situations: all("first") });
    await exchange.walk(EVENTS);
    const base = (await exchange.grant(EVENTS)).base_version!;
    const hook = await webhook();
    expect(await hook.deliver([EVENTS])).toMatchObject({ status: "delivered" });
    await poll(a, EVENTS, clock.advance(5), { situations: all("changed") });
    const late = await pushed(base);
    expect(late.orderedItems).toMatchObject([{ operation: "update", recordId: id("n2") }]);

    await end("gone", "rights_revoked");
    if (told === "apart") expect(await hook.deliver([EVENTS])).toMatchObject({ delivered: 2 });
    // The publisher then asks for patience on the erasures themselves: nothing reads them yet.
    expect((await exchange.check()).due).toMatchObject([{ controls: true }]);
    const waiting = await exchange.grant(EVENTS);
    expect(waiting).toMatchObject({ state: "current", walk: null, controls_pending: true });
    expect(await held()).toContain(id("n2"));

    await end("n2", "cancelled");
    const { cursor } = await hook.current();
    expect(await hook.deliver([EVENTS])).toMatchObject({
      status: "delivered",
      delivered: told === "apart" ? 1 : 3,
    });
    // The sender goes on and never says it again, so it has to have been taken.
    expect((await hook.current()).cursor).not.toBe(cursor);
    expect(await held()).toEqual([id("n1")]);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      controls_pending: true,
      base: waiting.base,
      base_version: waiting.base_version,
      expires_at: waiting.expires_at,
    });

    // A record is kept out meanwhile, and one that ended stays so after a restart.
    await poll(a, EVENTS, clock.advance(5), {
      situations: [closure("n1", clock.now), closure("n3", clock.now)],
    });
    await hook.deliver([EVENTS]);
    exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
    expect(await push(late)).toMatchObject({ landed: 0, unused: 1 });
    expect(await held()).toEqual([id("n1")]);
    await exchange.controls(EVENTS);
    expect(await push(late)).toMatchObject({ landed: 0, unused: 1 });
    expect(await held()).toEqual([id("n1")]);
    await exchange.round();
    expect(await held()).toEqual([id("n1"), id("n3")]);
    expect(await shown(b, "situation", clock.now)).toEqual(
      await expected(a, "situation", EVENTS, clock.now, { area: AMSTERDAM.area }),
    );
  },
);

it("takes an end that a walk held up by an erasure would state only later", async () => {
  await poll(a, EVENTS, clock.advance(5), {
    situations: ["n1", "n2", "gone"].map((local) => closure(local, clock.now)),
  });
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await end("n2", "cancelled");
  const ended = await pushed(base);
  // The walk began after the end and has landed one page, which does not reach it.
  const { held: asked, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  const { done: _done, ...page } = answer.value;
  expect(
    await exchange.land(asked, request, { ...page, intervals: [], next: "further" }),
  ).toMatchObject({ status: "landed", done: false });
  await end("gone", "rights_revoked");
  expect((await exchange.check()).due).toMatchObject([{ controls: true }]);
  expect((await exchange.grant(EVENTS)).walk?.startVersion).toBe(base + 1);
  expect(await held()).toContain(id("n2"));
  expect(await push(ended)).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await held()).toEqual([id("gone"), id("n1")]);
});

it("ends only the earlier version on an exit while the erasures wait, and keeps the broader grant owed the new one", async () => {
  const broad: Selection = { source: EVENTS, coverage: { situation: "current" }, uses: ["alerts"] };
  await poll(a, EVENTS, clock.advance(5), {
    situations: [closure("n1", clock.now), closure("gone", clock.now)],
  });
  await exchange.ask([AMSTERDAM, broad]);
  const walkBoth = async () => {
    for (const grant of await exchange.grants()) {
      const only = new Exchange(exchange.publisher, exchange.receiver);
      only.grant = async () => (await exchange.grants()).find((g) => g.ref === grant.ref)!;
      await only.walk(EVENTS);
    }
  };
  await walkBoth();
  const alerts = () => b.sql`SELECT id FROM conditions.peer_situations(${clock.now},'alerts')`;
  const filter = { bbox: AMSTERDAM.area! };
  await end("gone", "rights_revoked");
  const { highWaterMark: after } = await readOutbox(a.sql, { filter, now: clock.now });
  expect((await exchange.check()).due).toMatchObject([{ controls: true }, { controls: true }]);
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 6 })] });
  const exit = wirePage(await readOutbox(a.sql, { after, filter, now: clock.now }));
  expect(exit.orderedItems).toMatchObject([{ operation: "exit", recordId: id("n1") }]);
  expect(await push(exit)).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await held()).toEqual([id("gone")]);
  expect(await alerts()).toEqual([{ id: id("gone") }]);
  const { version } = exit.orderedItems[0] as { version: number };
  expect(await b.sql`SELECT DISTINCT version::int AS version FROM conditions.peer_mark`).toEqual([
    { version: version - 1 },
  ]);
  await exchange.controls();
  await walkBoth();
  // It left the webhook's area and the narrow grant, never the broad one.
  expect(await held()).toEqual([]);
  expect(await alerts()).toEqual([{ id: id("n1") }]);
});

it("extends no deadline and claims no progress: the next walk states the same again", async () => {
  await exchange.walk(EVENTS);
  const before = await exchange.grant(EVENTS);
  await poll(a, EVENTS, clock.advance(120), {
    situations: [closure("n1", clock.now), closure("n2", clock.now)],
  });
  await push(await pushed(before.base_version!));
  const after = await exchange.grant(EVENTS);
  expect(after).toMatchObject({
    base: before.base,
    base_version: before.base_version,
    polled_at: before.polled_at,
  });
  expect(after.received_version).toBeGreaterThan(before.base_version!);
  await exchange.round();
  expect(await shown(b, "situation", clock.now)).toEqual(
    await expected(a, "situation", EVENTS, clock.now, { area: AMSTERDAM.area }),
  );
  const walked = await exchange.grant(EVENTS);
  expect(walked.base_version).toBeGreaterThanOrEqual(walked.received_version);
});

it("waits for the next renewal of what it still holds, not of a record that ended or lapsed", async () => {
  const until = (sec: number) => new Date(Date.parse(START) + sec * 1000).toISOString();
  await poll(a, EVENTS, clock.now, {
    situations: Object.entries({ ended: 180, lapsing: 240, last: 600 }).map(([name, sec]) =>
      closure(name, clock.now, { expiresAt: until(sec) }),
    ),
  });
  await exchange.walk(EVENTS);
  const renewal = async () => (await exchange.grant(EVENTS)).deadline_at?.toISOString();
  expect(await renewal()).toBe(until(180));
  const base = (await exchange.grant(EVENTS)).base_version!;
  await end("ended", "cancelled");
  expect(await push(await pushed(base))).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await renewal()).toBe(until(240));
  clock.advance(240);
  expect(await renewal()).toBe(until(600));
});

it("takes nothing older once it knows of an end, in whatever order the two arrive", async () => {
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(120), {
    situations: [
      closure("n1", clock.now, { headline: [{ lang: "en", text: "changed" }] }),
      closure("n2", clock.now),
    ],
  });
  const changes = await pushed(base);
  await end("n1", "cancelled");
  await end("n2", "cancelled");
  const ends = { orderedItems: (await pushed(base)).orderedItems.slice(2) };
  // One whose start was seen, and one whose end comes first.
  expect(await push({ orderedItems: changes.orderedItems.slice(0, 1) })).toMatchObject({
    landed: 1,
  });
  expect(await push(ends)).toMatchObject({ landed: 1, unused: 1 });
  expect(await held()).toEqual([]);
  expect(await push(changes)).toEqual({ landed: 0, unused: 2, skipped: [] });
  expect(await held()).toEqual([]);
  // A page made before the ends arrives after them: a walk is held to them too.
  await exchange.round();
  expect(await held()).toEqual([]);
  expect(await b.sql`SELECT 1 FROM conditions.peer_mark`).toEqual([]);
  // What comes back after its end is taken: it is newer.
  await poll(a, EVENTS, clock.advance(120), { situations: [closure("n1", clock.now)] });
  await push(await pushed((await exchange.grant(EVENTS)).base_version!));
  expect(await held()).toEqual([id("n1")]);
});

it("keeps out of a walk what a push ended after the page was made", async () => {
  await exchange.walk(EVENTS);
  await poll(a, EVENTS, clock.advance(120), {
    situations: [closure("n1", clock.now), closure("n2", clock.now)],
  });
  const { held: asked, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  await end("n2", "cancelled");
  expect(await push({ orderedItems: (await pushed()).orderedItems.slice(-1) })).toMatchObject({
    unused: 1,
  });
  expect(await exchange.land(asked, request, answer.value)).toMatchObject({ status: "landed" });
  expect(await held()).toEqual([id("n1")]);
});

it("undoes what was pushed and came back before the walk", async () => {
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(120), {
    situations: [closure("n1", clock.now), closure("brief", clock.now)],
  });
  await push(await pushed(base));
  expect(await held()).toEqual([id("brief"), id("n1")]);
  // Its end is never pushed: the walk leaves it out.
  await poll(a, EVENTS, clock.advance(120), { situations: [closure("n1", clock.now)] });
  await exchange.round();
  expect(await held()).toEqual([id("n1")]);
});

it("takes an erasure whatever else holds, and nothing of another history or another origin", async () => {
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(120), {
    situations: [closure("n1", clock.now), closure("n2", clock.now)],
  });
  const page = await pushed(base);
  const foreign = page.orderedItems.map((entry) => ({
    ...(entry as object),
    sourceEpoch: crypto.randomUUID(),
  }));
  expect(await push({ orderedItems: foreign })).toEqual({ landed: 0, unused: 1, skipped: [] });
  expect(await landPushedPage(receiverOf(b, clock), "c.example.org", page)).toEqual({
    landed: 0,
    unused: 1,
    skipped: [],
  });

  await push(page);
  await end("n2", "rights_revoked");
  const [erasure] = (await pushed()).orderedItems.slice(-1);
  expect(erasure).toMatchObject({ operation: "erase", recordClass: "situation" });
  expect(JSON.stringify(erasure)).not.toContain("n2");
  expect(await push({ orderedItems: [erasure] })).toMatchObject({ landed: 1 });
  expect(await b.sql`SELECT 1 FROM conditions.peer_record WHERE record_id = ${id("n2")}`).toEqual(
    [],
  );
  // What was on its way when it was erased does not bring it back.
  expect(await push(page)).toMatchObject({ landed: 0 });
  expect(await held()).toEqual([id("n1")]);
});

it("attaches a pushed change to each matching grant and detaches the one it leaves", async () => {
  const broad: Selection = { source: EVENTS, coverage: { situation: "current" }, uses: ["alerts"] };
  await exchange.ask([AMSTERDAM, broad]);
  for (const grant of await exchange.grants()) {
    const only = new Exchange(exchange.publisher, exchange.receiver);
    only.grant = async () => (await exchange.grants()).find((g) => g.ref === grant.ref) ?? grant;
    await only.walk(EVENTS);
  }
  const alerts = () => b.sql`SELECT id FROM conditions.peer_situations(${clock.now},'alerts')`;
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 4.8 })] });
  const first = await pushed(base);
  await push(first);
  expect(await alerts()).toEqual([{ id: id("n1") }]);
  expect(await held()).toEqual([id("n1")]);
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 6.5 })] });
  await push(await pushed(base));
  await push(first);
  expect(await alerts()).toEqual([{ id: id("n1") }]);
  expect(await held()).toEqual([]);
});

it.each(["before", "during"])(
  "rechecks an empty area when a push arrived %s the check",
  async (when) => {
    const move = (lon: number) =>
      poll(a, EVENTS, clock.advance(10), { situations: [closure("n1", clock.now, { lon })] });
    await move(6);
    await exchange.walk(EVENTS);
    expect(await held()).toEqual([]);
    const base = (await exchange.grant(EVENTS)).base_version!;
    await move(4.9);
    const inside = await pushed(base);
    await move(6);
    const outside = await pushed(base + 1);
    if (when === "before") await push(inside);
    const grants = await exchange.grants();
    const request = checksRequest(exchange.receiver, A, grants);
    const answer = await readChecks(exchange.publisher, B, request);
    if (when === "during") {
      expect(answer.results[0]).toMatchObject({ status: "unchanged", version: base + 2 });
      await push(inside);
    } else expect(request.checks[0]?.base).toBeUndefined();
    expect(await held()).toEqual([id("n1")]);
    expect(await takeChecks(exchange.receiver, grants, answer)).toMatchObject([{ walk: true }]);
    expect((await exchange.grant(EVENTS)).base_version).toBe(base);
    await exchange.walk(EVENTS);
    expect(await held()).toEqual([]);
    expect(await push(outside)).toMatchObject({ unused: 1 });
    expect((await exchange.check()).due).toEqual([]);
    expect(await held()).toEqual([]);
  },
);

it("resolves a subscription exit independently for narrow and broad current grants", async () => {
  const broad: Selection = { source: EVENTS, coverage: { situation: "current" }, uses: ["alerts"] };
  await exchange.ask([AMSTERDAM, broad]);
  const walkBoth = async () => {
    for (const grant of await exchange.grants()) {
      const only = new Exchange(exchange.publisher, exchange.receiver);
      only.grant = async () => (await exchange.grants()).find((g) => g.ref === grant.ref)!;
      await only.walk(EVENTS);
    }
  };
  await walkBoth();
  const alerts = () => b.sql`SELECT id FROM conditions.peer_situations(${clock.now},'alerts')`;
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 4.8 })] });
  const earlier = await pushed(base);
  const filter = { bbox: [4.7, 52.2, 5.1, 52.5] as [number, number, number, number] };
  const { highWaterMark: after } = await readOutbox(a.sql, { filter, now: clock.now });
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 6 })] });
  const exit = wirePage(await readOutbox(a.sql, { after, filter, now: clock.now }));
  expect(exit.orderedItems).toMatchObject([{ operation: "exit", recordId: id("n1") }]);
  expect(exit.orderedItems[0]).not.toHaveProperty("record");
  expect(await push(exit)).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await push(earlier)).toMatchObject({ unused: 1 });
  expect(await held()).toEqual([]);
  expect(await alerts()).toEqual([]);
  const check = checksRequest(exchange.receiver, A, await exchange.grants());
  expect(check.checks.map((entry) => entry.base)).toEqual([undefined, undefined]);
  expect((await exchange.check()).due).toMatchObject([{ walk: true }, { walk: true }]);
  await walkBoth();
  expect(await held()).toEqual([]);
  expect(await alerts()).toEqual([{ id: id("n1") }]);
  expect(await push(exit)).toMatchObject({ unused: 1 });
  expect((await exchange.check()).due).toEqual([]);
  expect(await alerts()).toEqual([{ id: id("n1") }]);
});

it.each(["in flight", "finished"] as const)(
  "keeps local display when a webhook exit overtakes a replacement whose broad walk is %s",
  async (when) => {
    await clear(b);
    await publishCatalogue(b);
    await poll(b, EVENTS, clock.now, { situations: [closure("local", clock.now)] });
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: clock.now });
    const reader: QueryRunner = {
      execute: async <T>(query: string, params: unknown[] = []) =>
        (await b.sql.unsafe(query, params as never[])) as unknown as T,
    };
    const display = async () =>
      (
        await listSituations(reader, { limit: 10, scope: "operator", at: new Date(clock.now) })
      ).records.map((r) => r["id"]);
    const broad: Selection = { source: EVENTS, coverage: { situation: "current" } };
    await exchange.ask(when === "finished" ? [broad, { ...AMSTERDAM, uses: ["alerts"] }] : [broad]);
    const { held: asked, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok || !answer.value.done) throw new Error("expected a single page");
    const { startVersion, done } = answer.value;
    expect(answer.value.version).toBe(startVersion);
    if (when === "finished") await exchange.land(asked, request, answer.value);
    expect(await display()).toEqual([id("local")]);

    const filter = { bbox: AMSTERDAM.area };
    const { highWaterMark: after } = await readOutbox(a.sql, { filter, now: clock.now });
    await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 6 })] });
    const exit = wirePage(await readOutbox(a.sql, { after, filter, now: clock.now }));
    expect(exit.orderedItems).toMatchObject([{ operation: "exit", version: startVersion + 1 }]);
    await push(exit);

    // Reconstruct the receiver from committed state, including the outstanding request.
    exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
    if (when === "in flight") {
      const resumed = await exchange.grant(EVENTS);
      expect(resumed.walk?.id).toBe(request.walk);
      expect(await exchange.land(resumed, request, answer.value)).toMatchObject({
        status: "landed",
        written: 0,
        done: true,
      });
      expect((await exchange.grant(EVENTS)).walk).toMatchObject({
        base: done.base,
        baseVersion: startVersion,
        overlapSince: Date.parse(START),
      });
    } else {
      const narrow = new Exchange(exchange.publisher, exchange.receiver);
      narrow.grant = async () => (await narrow.grants()).find((g) => g.selection.area)!;
      await narrow.walk(EVENTS);
      expect(await narrow.grant(EVENTS)).toMatchObject({
        base_version: startVersion + 1,
        walk: null,
      });
    }
    expect(await exchange.grant(EVENTS)).toMatchObject({
      base: done.base,
      base_version: startVersion,
      received_version: startVersion + 1,
    });
    expect(await display()).toEqual([id("local")]);
    // A separate settlement attempt also has to reject the outstanding sibling.
    await b.sql`SELECT conditions.settle_authority(${EVENTS}, ${clock.now})`;
    expect(await display()).toEqual([id("local")]);
    expect(await held()).toEqual([]);
    expect((await exchange.check()).due).toMatchObject([{ ref: asked.ref, walk: true }]);
    const repaired = await exchange.walk(EVENTS);
    expect(repaired.pages).toMatchObject([
      { baseVersion: startVersion, startVersion: startVersion + 1 },
    ]);
    expect(await display()).toEqual([id("n1")]);
    expect(await shown(b, "situation", clock.now)).toEqual(
      await expected(a, "situation", EVENTS, clock.now),
    );
    expect(await b.sql`SELECT id FROM conditions.peer_situations(${clock.now},'alerts')`).toEqual(
      [],
    );
    await exchange.ask([]);
    expect(await display()).toEqual([]);
  },
);

it("takes the new kind from a grant after a webhook stops following it", async () => {
  await exchange.walk(EVENTS);
  const filter = { kinds: ["incident"] };
  const { highWaterMark: after } = await readOutbox(a.sql, { filter, now: clock.now });
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(10), {
    situations: [
      closure("n1", clock.now, {
        kind: "roadworks",
        type: "works",
        planned: true,
        details: { kind: "roadworks", v: 1 },
      }),
    ],
  });
  const [change] = (await pushed(base)).orderedItems;
  expect(change).toMatchObject({ operation: "update" });
  const exit = { ...change, operation: "exit" };
  expect((await push({ orderedItems: [exit] })).skipped).toHaveLength(1);
  expect(await held()).toEqual([id("n1")]);
  const filtered = wirePage(await readOutbox(a.sql, { after, filter, now: clock.now }));
  expect(filtered.orderedItems).toMatchObject([{ operation: "exit", recordId: id("n1") }]);
  expect(await push(filtered)).toMatchObject({ landed: 1, skipped: [] });
  expect(await held()).toEqual([]);
  await exchange.round();
  expect((await shown(b, "situation", clock.now)).get(id("n1"))?.["kind"]).toBe("roadworks");
});

async function resetPage(reason = "restricted", highWaterMark = "101.0") {
  const { epoch } = await readOutbox(a.sql, { now: clock.now });
  return {
    epoch,
    highWaterMark,
    gap: { reason, reset: true, scope: "a".repeat(64) },
    orderedItems: [],
  };
}

it.each(["restricted", "oversize", "unproven"])(
  "hides the sending peer on a %s gap until a new full read",
  async (reason) => {
    await exchange.walk(EVENTS);
    const { held: asked, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const page = await resetPage(reason);
    await landPushedPage(exchange.receiver, "other.example.org", page);
    expect(await held()).toEqual([id("n1")]);
    await push(page);
    expect(await held()).toEqual([]);
    expect(await exchange.land(asked, request, answer.value)).toEqual({ status: "stale" });
    expect((await exchange.grant(EVENTS)).base).toBeNull();
    await exchange.round();
    expect(await held()).toEqual([id("n1")]);
    await push(page);
    expect(await held()).toEqual([id("n1")]);
  },
);

it("processes entries before a final gap and acknowledges only after hiding the affected state", async () => {
  await exchange.walk(EVENTS);
  const base = (await exchange.grant(EVENTS)).base_version!;
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("n1", clock.now, { lon: 4.8 })] });
  const page = { ...(await resetPage()), ...(await pushed(base)) };
  expect(await push(page)).toEqual({ landed: 1, unused: 0, skipped: [] });
  expect(await held()).toEqual([]);
  await exchange.round();
  expect(await held()).toEqual([id("n1")]);
});

it("orders reset positions within the accepted history and scope, and still takes erasures on replay", async () => {
  await exchange.walk(EVENTS);
  const first = await resetPage("restricted", "9007199254740992.9");
  await push({ ...first, gap: { ...first.gap, classes: ["feature"] } });
  expect(await held()).toEqual([id("n1")]);
  const before = await exchange.grant(EVENTS);
  await Promise.all([push(first), push(first)]);
  expect((await exchange.grant(EVENTS)).baseline).toBe(before.baseline + 1);
  await exchange.round();
  await push({ ...first, gap: { ...first.gap, classes: ["situation", "offer", "feature"] } });
  expect(await held()).toEqual([id("n1")]);
  await push({ ...first, priorityRestricted: true });
  expect(await held()).toEqual([]);
  await exchange.round();
  await push({ ...first, highWaterMark: "9007199254740992.10" });
  expect(await held()).toEqual([]);
  await exchange.round();
  const next = { ...first, highWaterMark: "9007199254740993.0" };
  await push(next);
  expect(await held()).toEqual([]);
  await exchange.round();
  const repaired = await exchange.grant(EVENTS);
  await push({ ...next, epoch: crypto.randomUUID(), highWaterMark: "9007199254740994.0" });
  expect(await exchange.grant(EVENTS)).toEqual(repaired);

  await end("n1", "rights_revoked");
  const erased = await pushed(repaired.base_version!);
  expect(erased.orderedItems).toMatchObject([{ operation: "erase" }]);
  expect(await push({ ...next, ...erased })).toMatchObject({ landed: 1 });
  expect(await held()).toEqual([]);
  expect((await exchange.grant(EVENTS)).baseline).toBe(repaired.baseline);
});

it("refuses an ambiguous push reset before taking any entries", async () => {
  await exchange.walk(EVENTS);
  const page = await resetPage();
  await expect(
    push({ ...page, gap: { reason: "restricted", scope: page.gap.scope } }),
  ).rejects.toThrow();
  await expect(push({ ...page, gap: { ...page.gap, reset: false } })).rejects.toThrow();
  await expect(push({ ...page, gap: { ...page.gap, classes: ["observation"] } })).rejects.toThrow();
  await expect(push({ ...page, epoch: "unknown" })).rejects.toThrow();
  await expect(push({ ...page, highWaterMark: "09.0" })).rejects.toThrow();
  await expect(push({ ...page, highWaterMark: "0.0" })).rejects.toThrow();
  await expect(push({ ...page, gap: { reason: "restricted", reset: true } })).rejects.toThrow();
  await expect(push({ ...page, gap: { ...page.gap, scope: "" } })).rejects.toThrow();
  expect(await held()).toEqual([id("n1")]);
});

it("accepts a lower reset cursor after a verified journal replacement and ignores the former history", async () => {
  await exchange.walk(EVENTS);
  const old = await resetPage();
  await push(old);
  await exchange.round();
  await a.sql`DELETE FROM conditions.federation_journal`;
  await ensureJournalEpoch(a.sql, { now: clock.advance(10) });
  await exchange.ask([AMSTERDAM]);
  await exchange.round();
  expect(await held()).toEqual([id("n1")]);
  const fresh = await resetPage("restricted", "2.0");
  expect(fresh.epoch).not.toBe(old.epoch);
  await push(fresh);
  expect(await held()).toEqual([]);
  await exchange.round();
  await push({ ...old, highWaterMark: "102.0" });
  await push(fresh);
  expect(await held()).toEqual([id("n1")]);
});
