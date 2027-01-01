import type { StandingPolicy } from "@openconditions/ingest-framework";
import {
  applySourcePolicies,
  eraseRecord,
  pruneOutbox,
  publishSources,
  reconcileFederation,
  sweepRecords,
  syncEventPublication,
} from "@openconditions/storage";
import { storedPolicy } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { MAX_RETAINED_SELECTIONS, PROTOCOL_VERSION } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { readOutbox } from "../outbox.js";
import { blockPeer, unblockPeer } from "../peer-blocklist.js";
import { grantsStand, readEvents, requestGrants } from "../publish/index.js";
import { publicationPermit } from "../publish/permit.js";
import { nextPageRequest, reclaimReceived } from "../receive/index.js";
import {
  A,
  B,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  FIRST_VERSION,
  FLOW,
  type Instance,
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  registry,
  site,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

const start = "2026-10-01T10:00:00.000Z";
const clock = clockAt(start);
let a: Instance;
let b: Instance;
let exchange: Exchange;
const history = { source: EVENTS, coverage: { situation: "events" } } as const;
const id = `oc:situation:${EVENTS}:one`;
const write = () => poll(a, EVENTS, clock.now, { situations: [closure("one", clock.now)] });
const erase = () =>
  eraseRecord(a.sql, { class: "situation", id }, { registry, instanceId: A, now: clock.now });
beforeAll(async () => {
  a = await startInstance(A, clock, { isolatedJournal: true });
  b = await startInstance(B, clock);
});
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});
beforeEach(async () => {
  clock.now = start;
  await clear(a);
  await clear(b);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
});

it("retires every journal position even when ordinary cleanup already removed the tombstone", async () => {
  await write();
  await exchange.ask([history]);
  await exchange.walk(EVENTS);
  await poll(a, EVENTS, clock.advance(5), { situations: [closure("other", clock.now)] });
  await sweepRecords(a.sql, {
    now: clock.advance(8 * 86400),
    registry,
    instanceId: A,
    maxAgeSec: 86400,
    historyDays: 7,
  });
  expect(await a.sql`SELECT 1 FROM conditions.situation WHERE id=${id}`).toEqual([]);
  await syncEventPublication(a.sql, []);
  expect(await erase()).toBe("erased");
  expect(await erase()).toBe("already erased");
  expect(await a.sql`SELECT 1 FROM conditions.federation_outbox WHERE record_id=${id}`).toEqual([]);
  const controls = await exchange.controls();
  expect(controls[0]?.page.controls).toMatchObject([{ class: "situation", kind: "erase" }]);
  expect(JSON.stringify(await readOutbox(a.sql, { now: clock.now }))).not.toContain(id);
  await syncEventPublication(a.sql, ["situation"]);
  await exchange.ask([history]);
  expect(JSON.stringify(await exchange.events(EVENTS))).not.toContain(id);
});

it.each([false, true])(
  "sends a site erasure by its reading position, with feature coverage %s",
  async (features) => {
    await poll(a, FLOW, clock.now, {
      features: [site("one", clock.now)],
      observations: [speed("one", 30, clock.now)],
    });
    await exchange.ask([
      {
        source: FLOW,
        properties: ["traffic.speed"],
        coverage: { observation: "current", ...(features ? { feature: "current" as const } : {}) },
      },
    ]);
    const walked = await exchange.walk(FLOW);
    const position = walked.pages.flatMap((p) => p.intervals).find((i) => i.class === "observation")
      ?.items[0]?.at;
    expect(position).toBeGreaterThan(0);
    await eraseRecord(
      a.sql,
      { class: "feature", id: `oc:feature:${FLOW}:one` },
      { registry, instanceId: A, now: clock.now },
    );
    expect((await exchange.check()).answer.results[0]?.controls).toBe(true);
    const [answer] = await exchange.controls();
    expect(answer?.page.controls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ class: "observation", position }),
        expect.objectContaining({ class: "feature" }),
      ]),
    );
    expect(JSON.stringify(answer?.page)).not.toContain("oc:");
    expect(
      await a.sql`SELECT 1 FROM conditions.federation_outbox WHERE record_class='observation'`,
    ).toEqual([]);
  },
);

const transition = (denied: boolean) =>
  a.sql.begin((tx) =>
    applySourcePolicies(
      tx,
      new Map([
        [
          EVENTS,
          {
            policy: {
              ...storedPolicy(denied ? { redistribute: "no" } : {}),
              reason: denied ? "operator" : "declared",
            } as StandingPolicy,
            changed: true,
            tightened: denied,
            advances: denied,
          },
        ],
      ]),
    ),
  );

// Pause at the transaction boundary, after the publisher has read the page.
function afterSnapshot(effect: () => Promise<unknown>) {
  let ran = false;
  exchange.publisher.sql = new Proxy(a.sql, {
    get(target, key, receiver) {
      if (key !== "begin") return Reflect.get(target, key, receiver);
      return async (...args: unknown[]) => {
        const made = await Reflect.apply(target.begin, target, args);
        if (!ran) {
          ran = true;
          await effect();
        }
        return made;
      };
    },
  });
  return () => ran;
}

it.each(["current", "events", "checks"])(
  "discards a prepared %s response on erasure",
  async (kind) => {
    await write();
    await exchange.ask([history]);
    await exchange.walk(EVENTS);
    const ran = afterSnapshot(erase);
    if (kind === "current") expect((await exchange.fetchPage(EVENTS)).answer.ok).toBe(false);
    if (kind === "events")
      expect((await readEvents(exchange.publisher, B, await eventRequest())).ok).toBe(false);
    if (kind === "checks")
      expect((await exchange.check()).answer.results[0]?.status).not.toBe("unchanged");
    expect(ran()).toBe(true);
  },
);

it("voids a grant even if withdrawal and restoration both happen between checks", async () => {
  await write();
  await exchange.ask([history]);
  await exchange.walk(EVENTS);
  const original = await exchange.grant(EVENTS);
  const ran = afterSnapshot(async () => {
    await transition(true);
    await transition(false);
  });
  expect((await exchange.fetchPage(EVENTS)).answer.ok).toBe(false);
  expect(ran()).toBe(true);
  await exchange.ask([history]);
  const current = await exchange.grant(EVENTS);
  expect(current.generation).toBeGreaterThan(original.generation);
  expect(current.state).toBe("pending");
});

it("states unused classes explicitly at fence zero", async () => {
  await a.sql`ALTER SEQUENCE conditions.offer_position_seq RESTART`;
  await a.sql`ALTER SEQUENCE conditions.feature_position_seq RESTART`;
  await write();
  await exchange.ask([
    { source: EVENTS, coverage: { feature: "current", offer: "current", situation: "current" } },
  ]);
  const walked = await exchange.walk(EVENTS);
  expect(walked.pages.flatMap((p) => p.intervals).filter((i) => i.class !== "situation")).toEqual(
    expect.arrayContaining(
      ["feature", "offer"].map((cls) => ({
        class: cls,
        after: 0,
        through: 0,
        items: [],
        mode: "whole",
      })),
    ),
  );
  expect(walked.written).toBe(1);
});

async function eventRequest() {
  const grant = await exchange.grant(EVENTS);
  return {
    type: "EventsRequest",
    protocol: PROTOCOL_VERSION,
    origin: A,
    audience: B,
    grant: grant.grant_id,
    generation: grant.generation,
    epoch: grant.epoch,
  } as const;
}
it("schedules a retention gap once after the last row, including a lost suffix in one version", async () => {
  await poll(a, EVENTS, clock.now, {
    situations: [closure("one", clock.now), closure("two", clock.now)],
  });
  await a.sql`UPDATE conditions.federation_outbox SET created_at=${start}::timestamptz-interval '40 days'`;
  await pruneOutbox(a.sql, { now: clock.now, batchSize: 1 });
  await exchange.ask([history]);
  expect((await exchange.check()).answer.results[0]?.events).toBe(true);
  const request = await eventRequest();
  const partial = await readEvents(exchange.publisher, B, {
    ...request,
    after: { version: FIRST_VERSION, ordinal: 1 },
  });
  expect(partial).toMatchObject({
    ok: true,
    value: {
      gaps: [
        {
          class: "situation",
          reason: "retention",
          through: { version: FIRST_VERSION, ordinal: 2 },
        },
      ],
    },
  });
  expect((await exchange.events(EVENTS))[0]?.gaps).toHaveLength(1);
  expect((await exchange.check()).answer.results[0]?.events).toBe(false);
});
it("refuses an event cursor ahead of the source", async () => {
  await write();
  await exchange.ask([history]);
  expect(
    await readEvents(exchange.publisher, B, {
      ...(await eventRequest()),
      after: { version: FIRST_VERSION + 1, ordinal: 0 },
    }),
  ).toMatchObject({ ok: false, refusal: { status: "invalid" } });
});
it("invalidates disabled event grants and records a gap when reactivated without a write", async () => {
  await write();
  await exchange.ask([history]);
  const request = await eventRequest();
  await syncEventPublication(a.sql, []);
  expect((await readEvents(exchange.publisher, B, request)).ok).toBe(false);
  await syncEventPublication(a.sql, ["situation"]);
  expect((await readEvents(exchange.publisher, B, request)).ok).toBe(false);
  await exchange.ask([history]);
  expect((await exchange.grant(EVENTS)).generation).toBeGreaterThan(request.generation);
  expect((await exchange.events(EVENTS))[0]?.gaps).toContainEqual(
    expect.objectContaining({ reason: "not_journalled", class: "situation" }),
  );
});
it("reports a move as a filtered end without naming an outside cancellation", async () => {
  await poll(a, EVENTS, clock.now, {
    situations: [closure("one", clock.now), closure("outside", clock.now, { lon: 6.5 })],
  });
  await poll(a, EVENTS, clock.advance(5), {
    situations: [closure("one", clock.now, { lon: 6.5 })],
  });
  const page = await readOutbox(a.sql, {
    now: clock.now,
    filter: { bbox: [4.7, 52.2, 5.1, 52.5] },
  });
  expect(page.orderedItems.map((i) => [i.operation, i.recordId])).toEqual([
    ["create", id],
    ["exit", id],
  ]);
  expect(page.orderedItems[1]?.record).toBeUndefined();
});

function withLockTimeout() {
  return new Proxy(a.sql, {
    get(target, key, receiver) {
      if (key !== "begin") return Reflect.get(target, key, receiver);
      return (fn: (tx: import("postgres").TransactionSql) => Promise<unknown>) =>
        target.begin(async (locked) => {
          await locked`SET LOCAL lock_timeout='500ms'`;
          return fn(locked);
        });
    },
  });
}
it("retains closed grants for controls without locking them on every unrelated request", async () => {
  await write();
  await exchange.ask([history]);
  await exchange.ask([]);
  await a.sql.begin(async (tx) => {
    await tx`SELECT id FROM conditions.federation_grant WHERE closed_at IS NOT NULL FOR UPDATE`;
    const result = await requestGrants({ ...exchange.publisher, sql: withLockTimeout() }, B, [
      { ...history, kinds: ["incident"] },
    ]);
    expect(result.results[0]).toHaveProperty("granted");
  });
});
it("withholds every unoffered journal entry including identifying ends", async () => {
  await write();
  await poll(a, EVENTS, clock.advance(10), { situations: [] });
  const page = await readOutbox(a.sql, { now: clock.now, offeredSources: [FLOW] });
  expect(page.orderedItems).toEqual([]);
  expect(page.gap).toBeUndefined();
  expect(page.highWaterMark).not.toBe("0.0");
});

it("replays an offer withdrawal at the same cursor even with no new event", async () => {
  const peer = {
    instanceId: B,
    actorUrl: `https://${B}/actor`,
    trustTier: 1 as const,
    pinnedKeys: [],
  };
  const read = async (after: string, sources?: string[]) => {
    const permit = await publicationPermit(a.sql, () => ({
      ...peer,
      ...(sources ? { offer: { sources } } : {}),
    }));
    return readOutbox(a.sql, { ...permit, after, now: clock.now });
  };
  await write();
  const first = await read("0.0");
  expect(first.orderedItems).toHaveLength(1);
  const withdrawn = await read(first.highWaterMark, [FLOW]);
  expect(withdrawn).toMatchObject({ orderedItems: [], gap: { reason: "restricted", reset: true } });
  expect(JSON.stringify(withdrawn)).not.toContain(EVENTS);
  expect(withdrawn.highWaterMark).not.toBe(first.highWaterMark);
  expect(await read(first.highWaterMark, [FLOW])).toEqual(withdrawn);
  await poll(a, EVENTS, clock.advance(10), { situations: [] });
  const excluded = await read(withdrawn.highWaterMark, [FLOW]);
  expect(excluded.orderedItems).toEqual([]);
  expect(excluded.gap).toBeUndefined();
  expect(excluded.highWaterMark).not.toBe(withdrawn.highWaterMark);
  expect((await read(excluded.highWaterMark, [FLOW, EVENTS])).gap).toBeUndefined();
});

it("serializes capture changes with writers that have already read the old coverage", async () => {
  await write();
  await publishSources(a.sql, [EVENTS], async (publication) => {
    await publication.reset(EVENTS);
    await expect(syncEventPublication(withLockTimeout(), [])).rejects.toMatchObject({
      code: "55P03",
    });
  });
  await syncEventPublication(a.sql, []);
  await syncEventPublication(a.sql, ["situation"]);
  const [state] =
    await a.sql`SELECT version,events_since FROM conditions.source_publication WHERE source_id=${EVENTS}`;
  expect(state?.events_since.situation).toBe(Number(state?.version) + 1);
});

it("invalidates old publisher work even when a block was lifted between checks", async () => {
  await write();
  await exchange.ask([history]);
  const request = await eventRequest();
  await blockPeer(a.sql, { peerId: B, now: clock.now, createdBy: "operator" });
  await unblockPeer(a.sql, B);
  expect((await readEvents(exchange.publisher, B, request)).ok).toBe(false);
  await exchange.ask([history]);
  expect((await exchange.grant(EVENTS)).generation).toBeGreaterThan(request.generation);
});

it("schedules the reset gap without waiting for another publication", async () => {
  await write();
  await a.sql`DELETE FROM conditions.federation_journal`;
  await ensureJournalEpoch(a.sql, { now: clock.advance(10) });
  await exchange.ask([history]);
  expect((await exchange.check()).answer.results[0]?.events).toBe(true);
  expect((await exchange.events(EVENTS))[0]?.gaps).toContainEqual(
    expect.objectContaining({ reason: "retention" }),
  );
  expect((await exchange.check()).answer.results[0]?.events).toBe(false);
});

it("reports a nonidentifying withdrawal to holders and new readers, then resumes after a lift", async () => {
  await write();
  const first = await readOutbox(a.sql, {});
  expect(first.orderedItems).toMatchObject([{ operation: "create", recordId: id }]);
  await transition(true);
  await reconcileFederation(a.sql);
  const old = await readOutbox(a.sql, { after: first.highWaterMark });
  const fresh = await readOutbox(a.sql, {});
  for (const page of [old, fresh]) {
    expect(page).toMatchObject({ orderedItems: [], gap: { reason: "restricted", reset: true } });
    expect(JSON.stringify(page)).not.toContain(id);
    expect(page.highWaterMark).not.toBe(first.highWaterMark);
  }
  expect(fresh.highWaterMark).toBe(old.highWaterMark);
  await transition(false);
  await reconcileFederation(a.sql);
  const resumed = await readOutbox(a.sql, { after: old.highWaterMark });
  expect(resumed.orderedItems).toMatchObject([{ operation: "create", recordId: id }]);
  expect(resumed).not.toHaveProperty("gap");
});

it("keeps erasures reachable while a source is pending cleanup", async () => {
  await poll(a, EVENTS, clock.now, {
    situations: [closure("one", clock.now), closure("two", clock.now)],
  });
  await erase();
  await a.sql`UPDATE conditions.source SET pending_removal='{}' WHERE id=${EVENTS}`;
  const held = await readOutbox(a.sql, {});
  expect(held).toMatchObject({ orderedItems: [], gap: { reset: true } });
  expect(JSON.stringify(held)).not.toContain("oc:situation:");
  const next = await readOutbox(a.sql, { after: held.highWaterMark });
  expect(next.orderedItems).toMatchObject([{ operation: "erase" }]);
  await a.sql`UPDATE conditions.source SET pending_removal=NULL WHERE id=${EVENTS}`;
  const repaired = await readOutbox(a.sql, {});
  expect(repaired.orderedItems).toMatchObject([
    { operation: "create", recordId: `oc:situation:${EVENTS}:two` },
    { operation: "erase" },
  ]);
});

it("holds an already prepared journal page when the class is disabled", async () => {
  await write();
  const { valid, ...permit } = await publicationPermit(a.sql);
  expect((await readOutbox(a.sql, permit)).orderedItems).toHaveLength(1);
  await syncEventPublication(a.sql, []);
  expect(await valid()).toBe(false);
  const disabled = await readOutbox(a.sql, {});
  expect(disabled).toMatchObject({ orderedItems: [], gap: { reason: "restricted", reset: true } });
  expect(JSON.stringify(disabled)).not.toContain(id);
  await poll(a, EVENTS, clock.advance(10), { situations: [] });
  const end = await readOutbox(a.sql, { after: disabled.highWaterMark });
  expect(end.orderedItems).toMatchObject([{ operation: "delete", recordId: id }]);
  await syncEventPublication(a.sql, ["situation"]);
  const reactivated = await readOutbox(a.sql, {});
  expect(reactivated).toMatchObject({ orderedItems: [], gap: { reset: true } });
  expect(reactivated.highWaterMark).toBe(disabled.highWaterMark);
});

it.each(["refusal", "lost refusal", "no request", "released"])(
  "forgets withdrawn events across renewal and restart (%s)",
  async (path) => {
    await write();
    await a.sql`UPDATE conditions.federation_outbox SET created_at=${clock.now}`;
    await exchange.ask([history]);
    await exchange.round();
    await exchange.controls();
    const before = await exchange.grant(EVENTS);
    expect(before.event_version).not.toBeNull();
    expect(before.control_version).not.toBeNull();
    expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(1);
    // The operator still permits retention for an ordinary release.
    if (path === "released") {
      await exchange.ask([]);
      await exchange.ask([history]);
      expect((await exchange.grant(EVENTS)).event_version).toBe(before.event_version);
      expect(
        await nextPageRequest(exchange.receiver, await exchange.grant(EVENTS)),
      ).toBeUndefined();
      expect((await exchange.check()).answer.results[0]?.controls).toBe(false);
      await exchange.walk(EVENTS);
      expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`).toHaveLength(1);
      await exchange.ask([]);
    }
    await transition(true);
    if (path === "refusal") {
      expect(await exchange.ask([history])).toMatchObject([{ status: "refused" }]);
      expect(await exchange.grants(true)).toMatchObject([
        { reason: "withdrawn", event_version: null, control_version: before.control_version },
      ]);
    }
    if (path === "lost refusal") await requestGrants(exchange.publisher, B, [history]);
    await transition(false);
    clock.advance(60);
    exchange = new Exchange(
      { ...publisherOf(a, clock), offerTo: () => ({ eventWindowSec: 30 }) },
      receiverOf(b, clock),
    );
    if (path === "released") {
      expect((await exchange.check()).answer.results[0]).toMatchObject({
        status: "ended",
        reason: "withdrawn",
      });
    }
    await exchange.ask([history]);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      event_version: null,
      event_ordinal: null,
      control_version: before.control_version,
    });
    await exchange.walk(EVENTS);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`).toHaveLength(0);
    await reclaimReceived(b.sql, { now: clock.now });
    expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(0);
    expect((await exchange.events(EVENTS))[0]?.gaps).toContainEqual(
      expect.objectContaining({ reason: "window" }),
    );
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`).toHaveLength(0);
    await poll(a, EVENTS, clock.advance(1), { situations: [closure("fresh", clock.now)] });
    await exchange.round();
    expect(
      await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now}) WHERE record_id LIKE '%:fresh'`,
    ).toHaveLength(1);
  },
);

it.each(["withdrawal", "replacement"])(
  "fences old history and marks on %s and drains each in bounded batches across regrant",
  async (change) => {
    await write();
    await exchange.ask([history]);
    await exchange.round();
    const stored = () => b.sql`
      SELECT (SELECT count(*)::int FROM conditions.peer_event) AS events,
             (SELECT count(*)::int FROM conditions.peer_event_gap) AS gaps,
             (SELECT count(*)::int FROM conditions.peer_mark) AS marks`;
    await b.sql`INSERT INTO conditions.peer_event
      (grant_ref, epoch, version, ordinal, position, operation, class, record_id, revision, journalled_at, received_at, record)
      SELECT grant_ref, epoch, n + 1000, ordinal, position, operation, class, record_id, revision, journalled_at, received_at, record
      FROM conditions.peer_event CROSS JOIN generate_series(1,2000) n`;
    await b.sql`INSERT INTO conditions.peer_event_gap
      (grant_ref, epoch, after_version, after_ordinal, through_version, through_ordinal, reason, noted_at)
      SELECT ref, epoch, n, 0, n, 1, 'unproven', ${clock.now} FROM conditions.peer_grant CROSS JOIN generate_series(1,2001) n`;
    await b.sql`INSERT INTO conditions.peer_mark (grant_ref,class,position,version)
      SELECT grant_ref, class, position + n, 9000 FROM conditions.peer_member CROSS JOIN generate_series(0,2000) n`;
    expect(await stored()).toEqual([{ events: 2001, gaps: 2001, marks: 2001 }]);
    if (change === "withdrawal") {
      await transition(true);
      await transition(false);
    } else {
      await a.sql`DELETE FROM conditions.federation_grant`;
    }
    await exchange.ask([history]);
    expect((await exchange.grant(EVENTS)).event_version).toBeNull();
    expect(await stored()).toEqual([{ events: 2001, gaps: 2001, marks: 2001 }]);
    const reclaim = (historyBudgetMs = 0) =>
      reclaimReceived(b.sql, { now: clock.now, batch: 1000, historyBudgetMs });
    expect(await reclaim()).toMatchObject({ events: 1000, gaps: 1000, marks: 1000 });
    expect(await stored()).toEqual([{ events: 1001, gaps: 1001, marks: 1001 }]);
    exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
    await exchange.walk(EVENTS);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${clock.now})`).toEqual([]);
    expect(await b.sql`SELECT 1 FROM conditions.peer_event_gaps(${clock.now})`).toEqual([]);
    expect(await b.sql`SELECT id FROM conditions.peer_situations(${clock.now})`).toEqual([{ id }]);
    await exchange.events(EVENTS);
    expect(await reclaim(30_000)).toMatchObject({ events: 1001, gaps: 1001, marks: 1001 });
    expect(await stored()).toEqual([{ events: 1, gaps: 0, marks: 0 }]);
    expect(await b.sql`SELECT record_id FROM conditions.peer_events(${clock.now})`).toEqual([
      { record_id: id },
    ]);
  },
);

it("withholds a prepared renewal if retention was withdrawn while it was signed", async () => {
  await write();
  await exchange.ask([history]);
  const answer = await requestGrants(exchange.publisher, B, [history]);
  const result = answer.results[0];
  if (!result || !("granted" in result)) throw new Error("grant refused");
  const valid = () => grantsStand(exchange.publisher, B, [result.granted], { allowPending: true });
  expect(await valid()).toBe(true);
  await transition(true);
  await transition(false);
  expect(await valid()).toBe(false);
});

it("names its own limit to a peer that keeps asking for other selections", async () => {
  const around = (shift: number) => ({
    ...history,
    area: [4 + shift, 52, 5 + shift, 53] as [number, number, number, number],
  });
  const ask = (...selections: unknown[]) =>
    requestGrants(exchange.publisher, B, selections).then(({ results }) =>
      results.map((r) => ("refused" in r ? r.refused : "granted")),
    );
  expect(await ask(around(0))).toEqual(["granted"]);
  // Nine times as many as a peer can hold ended within the last weeks.
  await a.sql`
    INSERT INTO conditions.federation_grant
      (audience, source_id, selection, selection_hash, since_version, rights_digest, epoch,
       issued_at, expires_at, closed_at, closed_reason)
    SELECT audience, source_id, selection, 'former ' || n, since_version, rights_digest, epoch,
           issued_at, expires_at, issued_at, 'released'
      FROM conditions.federation_grant, generate_series(1, ${MAX_RETAINED_SELECTIONS - 2}) n`;
  expect(await ask(around(0), around(0.1))).toEqual(["granted", "granted"]);
  expect(await ask(around(0), around(0.2))).toEqual(["granted", "too_many_selections"]);
  // One it had before is still the same row, and takes no more room.
  expect(await ask(around(0), around(0.1))).toEqual(["granted", "granted"]);
});
