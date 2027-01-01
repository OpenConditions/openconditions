import {
  listSituations,
  type QueryRunner,
  readGrid,
  readReceivedRecord,
} from "@openconditions/core";
import { holdRestored, releaseHold } from "@openconditions/core/server";
import { advanceInstanceRevision, readInstanceRevision } from "@openconditions/storage";
import { setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { blockPeer, unblockPeer } from "../peer-blocklist.js";
import { PAGE_BUDGET, readProducts, requestGrants } from "../publish/index.js";
import { takeGrants } from "../receive/index.js";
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
  receiverOf,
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

it("checks retention for event history separately from current display", async () => {
  await publishCatalogue(b);
  await setPermissions(b.sql, FLOW, { retain: "no" });
  await exchange.ask([{ selection: history, aliases: [FLOW] }]);
  await exchange.walk(EVENTS);
  await exchange.events(EVENTS);
  expect((await visible()).size).toBe(1);
  expect(await b.sql`SELECT 1 FROM conditions.peer_events(${start})`).toEqual([]);
});

it.each(["block", "alias policy", "restore", "journal"] as const)(
  "requires a new grant and baseline after %s, even for the same remote epoch",
  async (kind) => {
    await publishCatalogue(b);
    const wanted = [{ selection: history, aliases: [FLOW] }];
    await exchange.ask(wanted);
    await exchange.walk(EVENTS);
    await exchange.events(EVENTS);
    expect((await visible()).size).toBe(1);
    const before = await readInstanceRevision(b.sql);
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
    expect(await takeGrants(exchange.receiver, A, wanted, old, before.restrictedRevision)).toEqual(
      [],
    );
    expect(await exchange.grants()).toHaveLength(0);
    await exchange.ask(wanted);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      state: "pending",
      base: null,
      walk: null,
    });
    expect((await visible()).size).toBe(0);
    await exchange.walk(EVENTS);
    expect((await visible()).size).toBe(1);
    if (kind === "restore" || kind === "journal") {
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
    await a.sql`UPDATE conditions.source_status
       SET accepted_records_at = accepted_finished_at, accepted_finished_at = accepted_finished_at + interval '1 minute'
     WHERE source = ${EVENTS}`;
    expect(await page()).toMatchObject(pending);
    await a.sql`UPDATE conditions.source_status SET accepted_records_at = NULL WHERE source = ${EVENTS}`;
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

it.each([1, 2, 3])("cannot finish a baseline through refused page %i", async (bad) => {
  await poll(a, EVENTS, clock.now, {
    situations: ["one", "two", "three"].map((local) => closure(local, start)),
  });
  await exchange.ask([history]);
  for (let n = 1; n <= bad; n++) {
    const page = await exchange.fetchPage(EVENTS, { ...PAGE_BUDGET, items: 1, rows: 1 });
    if (!page.answer.ok) throw new Error("refused");
    if (n === bad) exchange.receiver.implausible = () => ["fixture rejection"];
    const result = await exchange.land(page.held, page.request, page.answer.value);
    expect(result).toMatchObject({ status: "landed", done: false });
    if (n === bad)
      expect(result).toMatchObject({
        refused: [{ reason: expect.stringMatching(/fixture rejection/) }],
      });
  }
  expect(await exchange.grant(EVENTS)).toMatchObject({
    state: "pending",
    base: null,
    walk: null,
    refused: 1,
    polled_at: null,
  });
  expect((await visible()).size).toBe(0);
  delete exchange.receiver.implausible;
  await exchange.round();
  expect((await visible()).size).toBe(3);
});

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
