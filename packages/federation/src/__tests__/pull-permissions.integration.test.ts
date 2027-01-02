import {
  listLatestObservations,
  listSituations,
  type QueryRunner,
  readGrid,
  readReceivedRecord,
} from "@openconditions/core";
import { holdRestored, releaseHold } from "@openconditions/core/server";
import { advanceInstanceRevision } from "@openconditions/storage";
import { acceptSource, setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { PROTOCOL_VERSION, type Selection } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { blockPeer, unblockPeer } from "../peer-blocklist.js";
import {
  PAGE_BUDGET,
  readChecks,
  readEvents,
  readProducts,
  requestGrants,
} from "../publish/index.js";
import {
  checksRequest,
  landEventsPage,
  reclaimReceived,
  switchAuthority,
  takeChecks,
  takeGrants,
} from "../receive/index.js";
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
  PARKING,
  poll,
  publishCatalogue,
  publisherOf,
  type Rec,
  receiverOf,
  registry,
  shown,
  site,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

const start = "2026-10-01T10:00:00.000Z";
const clock = clockAt(start);
const history: Selection = { source: EVENTS, coverage: { situation: "events" } };
const id = `oc:situation:${EVENTS}:one`;
let a: Instance;
let b: Instance;
let exchange: Exchange;
const reader: QueryRunner = {
  execute: async <T>(query: string, params: unknown[] = []) =>
    (await b.sql.unsafe(query, params as never[])) as unknown as T,
};
const publicList = async () =>
  (await listSituations(reader, { limit: 10, scope: "public", at: new Date(clock.now) })).records;
const write = (lon = 4.9) =>
  poll(a, EVENTS, clock.now, { situations: [closure("one", clock.now, { lon })] });
const visible = () => shown(b, "situation", clock.now);

beforeAll(async () => {
  a = await startInstance(A, clock);
  b = await startInstance(B, clock);
}, 120_000);
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});
beforeEach(async () => {
  clock.now = start;
  await clear(a);
  await clear(b);
  await b.setClock(null);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await write();
});

it("grants a subset of one offered product and checks it again at delivery", async () => {
  const product: Selection = {
    source: EVENTS,
    coverage: { situation: "current" },
    area: [3, 50, 6, 54],
    kinds: ["closure"],
  };
  const requested: Selection = { ...product, area: [4, 51, 5, 53] };
  const publisher = publisherOf(a, clock, { [B]: { selections: [product] } });
  const products = await readProducts(publisher, B, undefined);
  expect(products.products.map((p) => p.source)).toEqual([EVENTS]);
  expect(products.products[0]?.events).toEqual([]);
  const outside: Selection[] = [
    { ...requested, uses: ["alerts"] },
    { ...requested, coverage: { situation: "events" } },
    { ...requested, area: [4, 51, 7, 53] },
    { ...requested, kinds: ["closure", "roadworks"] },
    { source: EVENTS, coverage: { situation: "current" } },
  ];
  for (const selection of outside) {
    expect((await requestGrants(publisher, B, [selection])).results[0]).toHaveProperty("refused");
  }
  const bounded = new Exchange(publisher, receiverOf(b, clock));
  await bounded.ask([requested]);
  expect((await bounded.fetchPage(EVENTS)).answer.ok).toBe(true);
  publisher.offerTo = () => ({ selections: [{ ...product, area: [3, 50, 4, 54] }] });
  expect((await bounded.fetchPage(EVENTS)).answer).toMatchObject({
    ok: false,
    refusal: { status: "ended", reason: "denied" },
  });
  expect((await requestGrants(publisher, B, [requested])).results[0]).toHaveProperty("refused");
});

it("refuses a grant that echoes the hash but adds a use", async () => {
  const selection: Selection = { ...history, uses: ["alerts"] };
  const answer = await requestGrants(exchange.publisher, B, [selection]);
  const result = answer.results[0];
  if (!result || !("granted" in result)) throw new Error("grant refused");
  result.granted.uses.push("display");
  expect(await takeGrants(exchange.receiver, A, [{ selection }], answer)).toMatchObject([
    { status: "malformed" },
  ]);
  expect(await exchange.grants()).toHaveLength(0);
});

it.each([EVENTS, FLOW])(
  "applies the local policy of %s to the entire logical source",
  async (source) => {
    await publishCatalogue(b);
    await setPermissions(b.sql, source, { redistribute: "no" });
    const selection: Selection = { ...history, uses: ["display", "alerts"] };
    await exchange.ask([{ selection, aliases: [FLOW] }]);
    await exchange.walk(EVENTS);
    await exchange.events(EVENTS);
    expect(await publicList()).toHaveLength(0);
    expect(await readReceivedRecord(reader, "situation", id, new Date(start))).toHaveProperty(
      "id",
      id,
    );
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start},'alerts')`).toHaveLength(1);
    await setPermissions(b.sql, source, { display: "no" });
    expect(await readReceivedRecord(reader, "situation", id, new Date(start))).toBeUndefined();
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start},'alerts')`).toHaveLength(0);
    expect(await b.sql`SELECT 1 FROM conditions.peer_situations(${start},'alerts')`).toHaveLength(
      0,
    );
  },
);

it.each([
  [FLOW, "no", 1, 1],
  [EVENTS, "no", 1, 1],
  [EVENTS, "unknown", 2, 1],
  [EVENTS, "yes", 2, 2],
] as const)(
  "shows a received reading worked out of a source as its terms here let it be derived: %s, %s",
  async (source, derive, operator, anyone) => {
    await publishCatalogue(b);
    const made = speed("made", 40, start);
    await poll(a, FLOW, start, {
      observations: [
        speed("measured", 30, start),
        { ...made, provenance: { ...(made["provenance"] as Rec), origin: "derived" } },
      ],
    });
    await setPermissions(b.sql, source, { derive });
    const selection: Selection = {
      source: FLOW,
      properties: ["traffic.speed"],
      coverage: { observation: "current" },
    };
    await exchange.ask([{ selection, aliases: [EVENTS] }]);
    await exchange.walk(FLOW);
    const listed = async (scope: "operator" | "public") =>
      (await listLatestObservations(reader, registry, { scope, at: new Date(start), limit: 10 }))
        .records.length;
    expect([await listed("operator"), await listed("public")]).toEqual([operator, anyone]);
  },
);

it("keeps a permitted reading while an alias forbids deriving a grid or sharing it", async () => {
  await publishCatalogue(b);
  await poll(a, FLOW, start, {
    features: [site("one", start)],
    observations: [speed("one", 30, start)],
  });
  const selection: Selection = {
    source: FLOW,
    properties: ["traffic.speed"],
    coverage: { observation: "current" },
  };
  const receive = async () => {
    await exchange.ask([{ selection, aliases: [EVENTS] }]);
    await exchange.walk(FLOW);
  };
  const grid = async () =>
    (
      await readGrid(reader, {
        scope: "operator",
        property: "traffic.speed",
        cellDeg: 0.1,
        bbox: [4.7, 52.2, 5.1, 52.5],
        since: new Date(start),
        at: new Date(start),
      })
    ).cells;
  await receive();
  expect(await grid()).toHaveLength(1);
  await setPermissions(b.sql, EVENTS, { derive: "no", redistribute: "no" });
  await receive();
  expect((await shown(b, "observation", start)).size).toBe(1);
  expect(await grid()).toEqual([]);
  expect(await b.sql`SELECT 1 FROM conditions.peer_readings(${start},'display','share')`).toEqual(
    [],
  );
});

it.each([false, true])(
  "checks retention separately from current display, denied during request=%s",
  async (during) => {
    await publishCatalogue(b);
    if (!during) await setPermissions(b.sql, FLOW, { retain: "no" });
    await exchange.ask([{ selection: history, aliases: [FLOW] }]);
    await exchange.walk(EVENTS);
    expect((await exchange.check()).due.some((work) => work.events)).toBe(during);
    const grant = await exchange.grant(EVENTS);
    const request = {
      type: "EventsRequest",
      protocol: PROTOCOL_VERSION,
      origin: A,
      audience: B,
      grant: grant.grant_id,
      epoch: grant.epoch,
      generation: grant.generation,
    } as const;
    const page = await readEvents(exchange.publisher, B, request);
    if (!page.ok) throw new Error("no events");
    if (during) await setPermissions(b.sql, FLOW, { retain: "no" });
    expect(await landEventsPage(exchange.receiver, grant, request, page.value)).toEqual({
      status: "stale",
    });
    if (during) {
      await exchange.ask([{ selection: history, aliases: [FLOW] }]);
      await exchange.walk(EVENTS);
    }
    expect((await visible()).size).toBe(1);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toEqual([]);
    expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toEqual([]);
    expect((await exchange.grant(EVENTS)).event_version).toBeNull();
  },
);

it.each(["block", "alias policy", "restore", "journal"] as const)(
  "requires a new grant and baseline after %s, even for the same remote epoch",
  async (kind) => {
    await publishCatalogue(b);
    const wanted = [{ selection: history, aliases: [FLOW] }];
    await exchange.ask(wanted);
    await exchange.walk(EVENTS);
    await exchange.events(EVENTS);
    expect((await visible()).size).toBe(1);
    const old = await requestGrants(exchange.publisher, B, [history]);
    clock.advance(5);
    await write(5);
    const page = await exchange.fetchPage(EVENTS);
    if (!page.answer.ok) throw new Error("refused");
    if (kind === "block") {
      await blockPeer(b.sql, { peerId: A, createdBy: "test", now: clock.now });
      await unblockPeer(b.sql, A);
    } else if (kind === "alias policy") {
      await b.sql.begin(async (tx) => {
        await setPermissions(tx, FLOW, { display: "no" });
        await advanceInstanceRevision(tx, { restricts: true });
      });
      await setPermissions(b.sql, FLOW);
    } else if (kind === "restore") {
      await b.sql`INSERT INTO conditions.instance_identity(instance_id) VALUES (${B}) ON CONFLICT DO NOTHING`;
      await holdRestored(b.sql, { backup: "fixture" });
      expect((await visible()).size).toBe(0);
      expect(await b.sql.begin((tx) => releaseHold(tx))).toBe(true);
      // As the service does at its start: peers read this instance from the start as well.
      expect(await ensureJournalEpoch(b.sql, { now: clock.now })).toMatchObject({ started: true });
    } else {
      expect(await ensureJournalEpoch(b.sql, { now: clock.now })).toMatchObject({ started: false });
      expect((await visible()).size).toBe(1);
      await ensureJournalEpoch(b.sql, {
        now: clock.now,
        identity: { databaseOid: "1234567", systemIdentifier: "1234567" },
      });
    }
    expect((await visible()).size).toBe(0);
    expect(await exchange.land(page.held, page.request, page.answer.value)).toEqual({
      status: "stale",
    });
    expect(await exchange.grants()).toHaveLength(0);
    // An answer that was on its way meanwhile still says what the publisher grants, and that is all it does.
    expect(await takeGrants(exchange.receiver, A, wanted, old)).toMatchObject([
      { status: "replaced" },
    ]);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      state: "pending",
      base: null,
      walk: null,
    });
    expect((await visible()).size).toBe(0);
    await exchange.check();
    await exchange.walk(EVENTS);
    expect((await visible()).size).toBe(1);
    if (kind === "restore" || kind === "journal") {
      expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toHaveLength(0);
      await reclaimReceived(b.sql, { now: clock.now });
      expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(0);
      expect((await exchange.grant(EVENTS)).event_version).toBeNull();
    }
  },
);

it("keeps a restored publisher pending until every part has answered again", async () => {
  await exchange.ask([history]);
  const page = async () => (await exchange.fetchPage(EVENTS)).answer;
  expect(await page()).toMatchObject({ ok: true });
  const pending = { ok: false, refusal: { status: "pending", reason: "rebuilding" } };
  await a.sql`
    INSERT INTO conditions.instance_recovery
      (origin, exported_at, exported_revision, restored_at, resumed_at)
    VALUES ('database', ${start}, 1, ${start}, ${start})`;
  try {
    expect(await page()).toMatchObject(pending);
    const since = new Date(Date.parse(start) + 60_000);
    await acceptSource(a.sql, EVENTS, since, { records: start });
    expect(await page()).toMatchObject(pending);
    await acceptSource(a.sql, EVENTS, since);
    expect(await page()).toMatchObject({ ok: true });
  } finally {
    await a.sql`DELETE FROM conditions.instance_recovery`;
  }
});

it("hides a rebuilding source and discards a late page until a full walk succeeds", async () => {
  await exchange.ask([history]);
  await exchange.walk(EVENTS);
  const page = await exchange.fetchPage(EVENTS);
  if (!page.answer.ok) throw new Error("refused");
  await a.sql`UPDATE conditions.source_publication SET pending=true`;
  await exchange.check();
  expect((await visible()).size).toBe(0);
  expect(await b.sql`SELECT 1 FROM conditions.peer_member`).toHaveLength(1);
  expect(await exchange.land(page.held, page.request, page.answer.value)).toEqual({
    status: "stale",
  });
  await a.sql`UPDATE conditions.source_publication SET pending=false`;
  await exchange.round();
  expect((await visible()).size).toBe(1);
});

it.each([1, 2, 3])(
  "leaves out the record of page %i it cannot take, and counts it",
  async (bad) => {
    const all = (text: string) => ({
      situations: ["one", "two", "three"].map((local) =>
        closure(local, clock.now, { headline: [{ lang: "en", text }] }),
      ),
    });
    const names = async () =>
      [...(await visible()).keys()].map((id) => id.split(":").at(-1)).sort();
    await publishCatalogue(b);
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: start });
    const received = async () =>
      (await b.sql`SELECT conditions.source_is_received(${EVENTS}) AS yes`)[0]!["yes"];
    await poll(a, EVENTS, clock.now, all("first"));
    await exchange.ask([history]);
    let left = "";
    for (let n = 1; n <= 3; n++) {
      const page = await exchange.fetchPage(EVENTS, { ...PAGE_BUDGET, items: 1, rows: 1 });
      if (!page.answer.ok) throw new Error("refused");
      if (n === bad) exchange.receiver.implausible = () => ["fixture rejection"];
      const result = await exchange.land(page.held, page.request, page.answer.value);
      delete exchange.receiver.implausible;
      expect(result).toMatchObject({ status: "landed", done: n === 3 });
      if (n !== bad) continue;
      left = String(page.answer.value.intervals[0]!.items[0]!.record["id"]).split(":").at(-1)!;
      expect(result).toMatchObject({
        refused: [{ reason: expect.stringMatching(/fixture rejection/) }],
      });
    }
    const rest = ["one", "three", "two"].filter((name) => name !== left);
    expect(await exchange.grant(EVENTS)).toMatchObject({ state: "current", refused: 1 });
    // Another origin is not replaced by one that lacks a record, and shows nothing here to compare with.
    expect(await received()).toBe(false);
    await b.sql`UPDATE conditions.source_authority SET shown_origin = origin, shown_generation = generation`;
    expect(await names()).toEqual(rest);
    // A quiet source is not read again for it, nor is the count lost with the next changes or a clean-up.
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
    clock.advance(60);
    await poll(
      a,
      EVENTS,
      clock.now,
      { situations: [closure(rest[0]!, clock.now, { headline: [{ lang: "en", text: "other" }] })] },
      { complete: false },
    );
    await exchange.round();
    await reclaimReceived(b.sql, { now: clock.now });
    expect(await names()).toEqual(rest);
    expect(await exchange.grant(EVENTS)).toMatchObject({ refused: 1, missing: {} });
    // It comes with its next change, and with any read of everything.
    if (bad === 1) {
      clock.advance(60);
      await poll(a, EVENTS, clock.now, all("second"));
    } else {
      await b.sql`UPDATE conditions.peer_grant SET base = 'forgotten'`;
      await exchange.check();
    }
    await exchange.walk(EVENTS);
    expect(await names()).toEqual(["one", "three", "two"]);
    expect(await exchange.grant(EVENTS)).toMatchObject({ refused: 0 });
    expect(await b.sql`SELECT 1 FROM conditions.peer_mark`).toEqual([]);
  },
);

it("refuses a page that crosses grant expiry during admission", async () => {
  await exchange.ask([history]);
  const { held, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  exchange.receiver.implausible = () => {
    clock.advance(8 * 86400);
    return [];
  };
  expect(await exchange.land(held, request, answer.value)).toEqual({ status: "stale" });
  expect(await b.sql`SELECT 1 FROM conditions.peer_member`).toHaveLength(0);
});

it("retires outgoing grants when the operator blocks the subscriber between requests", async () => {
  await exchange.ask([history]);
  await blockPeer(a.sql, { peerId: B, createdBy: "test", now: start });
  await unblockPeer(a.sql, B);
  expect(
    await a.sql`SELECT closed_at,closed_reason FROM conditions.federation_grant WHERE audience=${B}`,
  ).toMatchObject([{ closed_at: new Date(start), closed_reason: "denied" }]);
});

it.each([false, true])(
  "discards history on local alias denial, even when closed=%s",
  async (closed) => {
    await publishCatalogue(b);
    const wanted = [{ selection: history, aliases: [FLOW] }];
    await exchange.ask(wanted);
    await exchange.round();
    const before = await exchange.grant(EVENTS);
    expect(before.event_version).not.toBeNull();
    if (closed) await exchange.ask([]);
    await setPermissions(b.sql, FLOW, { retain: "no" });
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toEqual([]);
    expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(1);
    expect(await exchange.grants(true)).toMatchObject([
      { event_version: null, event_ordinal: null },
    ]);
    await setPermissions(b.sql, FLOW);
    await exchange.ask(wanted);
    await exchange.walk(EVENTS);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toEqual([]);
    expect((await exchange.check()).due.some((work) => work.events)).toBe(true);
    await exchange.events(EVENTS);
    expect((await reclaimReceived(b.sql, { now: clock.now })).events).toBe(1);
    expect(await b.sql`SELECT 1 FROM conditions.peer_event`).toHaveLength(1);
    expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toHaveLength(1);
  },
);

it.each(["missing", "duplicate", "unrequested"])(
  "rejects a %s check before any result takes effect",
  async (kind) => {
    await exchange.ask([history, { ...history, kinds: ["incident"] }]);
    await exchange.walk(EVENTS);
    const grants = await exchange.grants();
    const answer = await readChecks(
      exchange.publisher,
      B,
      checksRequest(exchange.receiver, A, grants),
    );
    const result = answer.results[0];
    if (!result) throw new Error("no answer");
    result.status = "ended";
    result.reason = "withdrawn";
    if (kind === "missing") answer.results.pop();
    if (kind === "duplicate") answer.results.push({ ...result, status: "changed" });
    if (kind === "unrequested") answer.results[1] = { ...result, grant: crypto.randomUUID() };
    await expect(takeChecks(exchange.receiver, grants, answer)).rejects.toThrow();
    expect(await exchange.grants(true)).toEqual(grants);
  },
);

it.each(["missing", "extra", "same id", "reordered"])(
  "rejects a malformed renewal batch (%s) before replacing any grant",
  async (kind) => {
    const selections = [history, { ...history, kinds: ["incident"] }];
    await exchange.ask(selections);
    await exchange.walk(EVENTS);
    const held = await exchange.grants();
    const answer = await requestGrants(exchange.publisher, B, selections);
    const [first, second] = answer.results;
    if (!first || !second || !("granted" in first) || !("granted" in second))
      throw new Error("no grants");
    first.granted.generation++;
    if (kind === "missing") answer.results.pop();
    if (kind === "extra") answer.results.push(first);
    if (kind === "same id") second.granted.grant = first.granted.grant;
    if (kind === "reordered") answer.results.reverse();
    const outcomes = await takeGrants(
      exchange.receiver,
      A,
      selections.map((selection) => ({ selection })),
      answer,
    );
    expect(outcomes.every((o) => o.status === "malformed")).toBe(true);
    expect(await exchange.grants(true)).toEqual(held);
  },
);

it.each([
  { sourceId: EVENTS, joinOnReturn: false },
  { sourceId: FLOW, joinOnReturn: false },
  { sourceId: FLOW, joinOnReturn: true },
])(
  "hands every alias back on the local poll alone ($sourceId first, join on return $joinOnReturn)",
  async ({ sourceId, joinOnReturn }) => {
    await publishCatalogue(b);
    const local = (source: string, key: string) => {
      const event = closure(key, start);
      return {
        ...event,
        id: `oc:situation:${source}:${key}`,
        provenance: { ...(event["provenance"] as object), sourceId: source },
      };
    };
    const other = local(PARKING, "other");
    const mine = local(FLOW, "one");
    await poll(b, PARKING, start, { situations: [other] });
    await poll(b, FLOW, start, { situations: [mine] });
    const choice = {
      sourceId,
      aliases: [sourceId === EVENTS ? FLOW : EVENTS, "name-only"],
      by: "test",
    };
    if (!joinOnReturn) {
      await switchAuthority(b.sql, { ...choice, origin: A, now: clock.advance(10) });
    }
    await exchange.ask([history]);
    await exchange.walk(EVENTS);
    await switchAuthority(b.sql, { ...choice, origin: null, now: clock.advance(10) });
    const page = (cursor?: string) =>
      listSituations(reader, {
        limit: 1,
        scope: "public",
        at: new Date(clock.now),
        ...(cursor && { cursor }),
      });
    const first = await page();
    expect(first.records.map((r) => r["id"])).toEqual([other.id]);
    expect((await page(first.next!)).records.map((r) => r["id"])).toEqual([id]);

    // A reply that carried the old records forward does not confirm the event.
    await acceptSource(b.sql, FLOW, clock.advance(10), { records: start });
    await b.sql`SELECT conditions.settle_authority(${FLOW}, ${clock.now})`;
    expect((await publicList()).map((r) => r["id"])).toEqual([other.id, id]);

    await poll(b, FLOW, clock.advance(10), { situations: [mine] });
    expect((await page(first.next!)).records).toEqual([]);
    expect((await publicList()).map((r) => r["id"])).toEqual([other.id, mine.id]);
    expect(
      await b.sql`SELECT source_id FROM conditions.source_authority
      WHERE shown_origin IS NOT NULL OR shown_generation <> generation`,
    ).toEqual([]);
    expect(await exchange.grants(true)).toMatchObject([{ state: "closed", reason: "displaced" }]);
  },
);

const direct = async () =>
  (
    await listSituations(reader, { limit: 10, scope: "operator", at: new Date(clock.now) })
  ).records.map((r) => r["id"]);

it.each(["refused", "expired", "too late", "tight", "product"] as const)(
  "preserves direct authority until all required selections can stand (%s)",
  async (kind) => {
    await publishCatalogue(b);
    await poll(b, EVENTS, start, { situations: [closure("direct", start)] });
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: start });
    const second: Selection = {
      source: EVENTS,
      coverage: { feature: kind === "refused" ? "events" : "current" },
    };
    const chosen = async () =>
      (
        await b.sql`SELECT shown_origin FROM conditions.source_authority WHERE source_id=${EVENTS}`
      )[0]?.["shown_origin"];
    if (kind === "tight")
      await poll(a, EVENTS, start, {
        situations: [closure("one", start, { expiresAt: "2026-10-01T10:02:25.000Z" })],
      });
    await exchange.ask(kind === "refused" || kind === "expired" ? [history, second] : [history]);
    const first = await exchange.fetchPage(EVENTS);
    if (!first.answer.ok || !first.answer.value.evidence) throw new Error("no current page");
    if (kind === "product") first.answer.value.evidence.recordsUntil = "2026-10-01T10:02:25.000Z";
    if (kind === "too late") clock.advance(3599);
    await exchange.land(first.held, first.request, first.answer.value);
    if (kind === "expired") {
      const [, other] = await exchange.grants();
      if (!other) throw new Error("second selection missing");
      await b.sql`UPDATE conditions.peer_grant SET expires_at=${clock.now} WHERE ref=${first.held.ref}`;
      const another = new Exchange(exchange.publisher, exchange.receiver);
      another.grant = async () =>
        (await another.grants()).find((g) => g.ref === other.ref) ?? other;
      await another.walk(EVENTS);
    }
    expect(await chosen()).toBeNull();
    expect((await visible()).size).toBe(0);
    if (kind !== "too late") expect(await direct()).toEqual([`oc:situation:${EVENTS}:direct`]);
    if (kind === "refused") {
      await exchange.ask([history]);
      await exchange.walk(EVENTS);
      expect(await chosen()).toBe(A);
      expect(await direct()).toEqual([id]);
    }
  },
);

it.each(["quiet", "churning", "late"] as const)(
  "bounds a handover across repeated overlaps and restart (%s)",
  async (ending) => {
    await publishCatalogue(b);
    await poll(b, EVENTS, start, { situations: [closure("direct", start)] });
    await switchAuthority(b.sql, { sourceId: EVENTS, origin: A, by: "test", now: start });
    const publish = () =>
      poll(a, EVENTS, clock.now, {
        situations: [
          closure("one", start),
          closure("two", start),
          closure("away", start, { lon: 8, headline: [{ lang: "en", text: clock.now }] }),
        ],
      });
    await publish();
    await exchange.ask([{ ...history, area: [4, 52, 5, 53] }]);
    const budget = { ...PAGE_BUDGET, rows: 2 };
    const churn = async (seconds: number) => {
      const { pages } = await exchange.walk(EVENTS, {
        budget,
        between: async () => {
          clock.advance(seconds);
          await publish();
        },
      });
      expect(pages).toHaveLength(2);
      expect(pages[1]!.version).toBeGreaterThan(pages[0]!.startVersion);
      return pages[0]!.startVersion;
    };
    for (let i = 0; i < 3; i++) {
      const version = await churn(30);
      exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
      expect(await exchange.grant(EVENTS)).toMatchObject({
        base_version: version,
        walk: { overlapSince: Date.parse(start) },
      });
      expect(await direct()).toEqual([`oc:situation:${EVENTS}:direct`]);
    }
    if (ending === "quiet") {
      await exchange.walk(EVENTS, { budget });
      expect((await exchange.grant(EVENTS)).walk).toBeNull();
      expect([...(await visible()).keys()].sort()).toEqual([id, `oc:situation:${EVENTS}:two`]);
    } else {
      if (ending === "churning") await churn(30);
      else {
        clock.advance(31);
        await exchange.walk(EVENTS, { budget });
      }
      expect(await exchange.grants(true)).toMatchObject([{ state: "closed", reason: "too_late" }]);
      expect(await direct()).toEqual([`oc:situation:${EVENTS}:direct`]);
    }
  },
);

it("keeps the first remaining deadline through partial changes and clears it after an empty repair", async () => {
  const expiresAt = "2026-10-01T10:10:00.000Z";
  const first = closure("one", start, { expiresAt });
  await poll(a, EVENTS, start, { situations: [first, closure("other", start)] });
  await exchange.ask([history]);
  await exchange.walk(EVENTS);
  const deadline = async () => (await exchange.grant(EVENTS)).deadline_at?.toISOString();
  expect(await deadline()).toBe(expiresAt);
  clock.advance(60);
  await poll(
    a,
    EVENTS,
    clock.now,
    { situations: [closure("other", clock.now, { lon: 5 })] },
    { complete: false },
  );
  await exchange.walk(EVENTS);
  expect(await deadline()).toBe(expiresAt);
  await poll(a, EVENTS, clock.advance(60), { situations: [] });
  await b.sql`UPDATE conditions.peer_grant SET state='pending',base=NULL,base_version=NULL`;
  await exchange.walk(EVENTS);
  expect((await visible()).size).toBe(0);
  expect(await deadline()).toBeUndefined();
});
