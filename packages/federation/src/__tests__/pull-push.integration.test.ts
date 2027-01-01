import { publishSources, tombstoneRecords } from "@openconditions/storage";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { landPushedPage } from "../receive/index.js";
import {
  A,
  B,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  expected,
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
           o.ordinal, o.operation, o.record_class AS "recordClass", o.record_id AS "recordId",
           o.tombstone_reason AS reason, o.snapshot AS record
      FROM conditions.federation_outbox o
      JOIN conditions.source_publication p USING (source_id)
     WHERE o.version > ${after} ORDER BY o.version, o.ordinal`;
  return {
    orderedItems: rows.map(({ reason, record, ...entry }) =>
      entry["operation"] === "delete" ? { ...entry, reason } : { ...entry, record },
    ),
  };
}

const push = async (page: { orderedItems: unknown[] }) =>
  landPushedPage(receiverOf(b, clock), A, page);
const held = async () => [...(await shown(b, "situation", clock.now)).keys()].sort();

const end = (local: string, reason: string) =>
  publishSources(a.sql, [EVENTS], (publication) =>
    tombstoneRecords(publication, EVENTS, "situation", [id(local)], reason, {
      registry,
      now: clock.now,
    }),
  );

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
    ahead: true,
  });
  await exchange.round();
  expect(await shown(b, "situation", clock.now)).toEqual(
    await expected(a, "situation", EVENTS, clock.now, { area: AMSTERDAM.area }),
  );
  expect(await exchange.grant(EVENTS)).toMatchObject({ ahead: false });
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
  expect(erasure).toMatchObject({ operation: "delete", reason: "rights_revoked" });
  expect(await push({ orderedItems: [erasure] })).toMatchObject({ landed: 1 });
  expect(await b.sql`SELECT 1 FROM conditions.peer_record WHERE record_id = ${id("n2")}`).toEqual(
    [],
  );
  // What was on its way when it was erased does not bring it back.
  expect(await push(page)).toMatchObject({ landed: 0 });
  expect(await held()).toEqual([id("n1")]);
});
