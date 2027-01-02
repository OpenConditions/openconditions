import { sealRecord } from "@openconditions/model";
import { publishSources, syncSources, tombstoneRecords } from "@openconditions/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ChecksAnswer, type Selection } from "../contract/index.js";
import { ensureJournalEpoch } from "../journal.js";
import { readOutbox } from "../outbox.js";
import { readProducts } from "../publish/index.js";
import {
  landEventsPage,
  reclaimReceived,
  reconcileGrants,
  switchAuthority,
  takeChecks,
  takeHistory,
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
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  registry,
  shown,
  site,
  source,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

/**
 * Who may see what was received and for how long, whose word counts for a
 * source, and what of a peer's word is taken over.
 */
type Rec = Record<string, unknown>;

const START = "2026-10-01T10:00:00.000Z";
const DAY = 86_400;
const C = "c.example.org";
const CLOSURES: Selection = { source: EVENTS, coverage: { situation: "current" } };
const HISTORY: Selection = { source: EVENTS, coverage: { situation: "events" } };
const clock = clockAt(START);
let a: Instance;
let b: Instance;
let exchange: Exchange;

const id = (local: string) => `oc:situation:${EVENTS}:${local}`;
const drafts = (...locals: string[]) => ({
  situations: locals.map((local) => closure(local, clock.now)),
});
const count = async ({ sql }: Instance, table: string) => {
  const [row] = await sql.unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM conditions.${table}`,
  );
  return row?.n ?? 0;
};
const showing = async (at = clock.now) => [...(await shown(b, "situation", at)).keys()].sort();
/** All that is kept of what was received. */
const kept = async () =>
  (await count(b, "peer_record")) +
  (await count(b, "peer_member")) +
  (await count(b, "peer_event"));
/** What this instance does by itself, of what its configuration asks of each peer. */
const reconcile = (wanted: readonly Selection[] | null) =>
  reconcileGrants(
    b.sql,
    new Map(wanted === null ? [] : [[A, wanted.map((selection) => ({ selection }))]]),
    wanted === null ? [] : [A],
    clock.now,
  );
const reclaim = () => reclaimReceived(b.sql, { now: clock.now });
const closedFor = async () => (await exchange.grants(true)).map((g) => [g.state, g.reason]);

/** What the publisher journalled. */
async function journalled() {
  const rows = await a.sql<Rec[]>`
    SELECT o.source_id AS "sourceId", p.epoch::text AS "sourceEpoch", o.version::int AS version,
           o.ordinal, o.position::int AS position, o.operation, o.record_class AS "recordClass",
           o.record_id AS "recordId", o.snapshot AS record
      FROM conditions.federation_outbox o JOIN conditions.source_publication p USING (source_id)
     WHERE o.operation IN ('create', 'update')
     ORDER BY o.version, o.ordinal`;
  return rows;
}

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
  await b.setClock(null);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
  await poll(a, EVENTS, clock.now, drafts("n1"));
});

describe("a grant whose time is over", () => {
  beforeEach(async () => {
    await exchange.ask([CLOSURES]);
    await exchange.round();
    await b.setClock(clock.now);
    expect(await showing()).toEqual([id("n1")]);
    clock.advance(8 * DAY);
    await b.setClock(clock.now);
  });

  it("lets nobody see anything, whatever instant they ask about", async () => {
    expect(await showing(START)).toEqual([]);
    expect(await showing()).toEqual([]);
  });

  it("is closed and emptied here, though its publisher answers nothing", async () => {
    expect(await reconcile([CLOSURES])).toEqual({ expired: 1, released: 0, untrusted: 0 });
    expect(await closedFor()).toEqual([["closed", "expired"]]);
    await reclaim();
    expect(await kept()).toBe(0);
  });
});

it("takes no page that was asked for while the grant still stood", async () => {
  await exchange.ask([CLOSURES]);
  await exchange.check();
  const { held, request, answer } = await exchange.fetchPage(EVENTS);
  if (!answer.ok) throw new Error("refused");
  clock.advance(8 * DAY);
  expect(await exchange.land(held, request, answer.value)).toEqual({ status: "stale" });
  expect(await count(b, "peer_record")).toBe(0);
});

describe("a grant this instance no longer wants", () => {
  beforeEach(async () => {
    await exchange.ask([HISTORY]);
    await exchange.round();
    expect(await count(b, "peer_event")).toBe(1);
  });

  it("shows nothing from the moment another selection is configured, before anyone is asked", async () => {
    await reconcile([{ ...HISTORY, kinds: ["roadworks"] }]);
    expect(await showing()).toEqual([]);
    expect(await closedFor()).toEqual([["closed", "released"]]);
  });

  it("is still told of erasures when nothing is wanted of its peer any more", async () => {
    await reconcile([]);
    await reclaim();
    expect(await count(b, "peer_event")).toBe(1);
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(publication, EVENTS, "situation", [id("n1")], "rights_revoked", {
        registry,
        now: clock.now,
      }),
    );
    await exchange.round();
    expect(await kept()).toBe(0);
  });

  it("leaves nothing once its publisher withdraws what it gave", async () => {
    await reconcile([]);
    await publishCatalogue(a, { [EVENTS]: { restricted: true } });
    await exchange.check();
    expect(await closedFor()).toEqual([["closed", "withdrawn"]]);
    await reclaim();
    expect(await kept()).toBe(0);
  });

  it("leaves nothing once its publisher is no peer any more", async () => {
    expect(await reconcile(null)).toEqual({ expired: 0, released: 0, untrusted: 1 });
    expect(await showing()).toEqual([]);
    await reclaim();
    expect(await kept()).toBe(0);
  });

  it("leaves nothing of a history that was replaced, however much was erased since", async () => {
    const many = Array.from({ length: 201 }, (_, i) => `m${i}`);
    await poll(a, EVENTS, clock.now, drafts(...many));
    await exchange.round();
    await reconcile([]);
    await ensureJournalEpoch(a.sql, {
      now: clock.advance(60),
      identity: { databaseOid: "1", systemIdentifier: "1" },
    });
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(publication, EVENTS, "situation", many.map(id), "rights_revoked", {
        registry,
        now: clock.now,
      }),
    );
    // One answer of the new history is enough: nothing has to be read page by page.
    await exchange.check();
    expect(await closedFor()).toEqual([["closed", "restored"]]);
    await reclaim();
    expect(await kept()).toBe(0);
  }, 60_000);
});

describe("a source its publisher hands to another", () => {
  const handOver = (origin: string | null, ids: [string, ...string[]] = [EVENTS]) =>
    switchAuthority(a.sql, {
      sourceId: ids[0],
      aliases: ids.slice(1),
      origin,
      by: "test",
      now: clock.now,
    });

  it("is no longer given, checked, read or journalled, though its records stay", async () => {
    await exchange.ask([CLOSURES]);
    await exchange.round();
    const page = await exchange.fetchPage(EVENTS);
    expect(page.answer.ok).toBe(true);
    await handOver(C);
    expect((await exchange.fetchPage(EVENTS)).answer).toMatchObject({
      ok: false,
      refusal: { status: "ended", reason: "denied" },
    });
    expect((await exchange.check()).answer.results[0]).toMatchObject({ status: "ended" });
    expect(await showing()).toEqual([]);
    expect(await exchange.ask([CLOSURES])).toMatchObject([{ status: "refused" }]);
    const { products } = await readProducts(exchange.publisher, B, undefined);
    expect(products.map((p) => p.source)).not.toContain(EVENTS);
    const journal = await readOutbox(a.sql, {
      after: "0.0",
      partOf: "https://a.example.org/peer/outbox",
      now: clock.now,
    });
    expect(journal.orderedItems).toEqual([]);
    expect(journal.gap).toEqual({ reason: "restricted", reset: true });
    expect(await count(a, "situation")).toBe(1);
  });

  it("goes with every name it has: names chosen apart before are one source from then on", async () => {
    await handOver(C);
    await handOver(C, [FLOW]);
    expect(await handOver(C, [EVENTS, FLOW])).toMatchObject({ changed: true });
    expect(await handOver(C, [EVENTS, FLOW])).toMatchObject({ changed: false });
    expect((await handOver(null, [EVENTS])).sources.sort()).toEqual([EVENTS, FLOW].sort());
    const origins = await a.sql`SELECT DISTINCT origin FROM conditions.source_authority`;
    expect(origins).toEqual([{ origin: null }]);
  });
});

describe("what a peer says", () => {
  it("is not taken of a history that has not begun, which would shut out the next one", async () => {
    const told = (epoch: string, startedAt: string) =>
      takeHistory(b.sql, A, { epoch, startedAt }, clock.now);
    const later = (sec: number) => new Date(Date.parse(clock.now) + sec * 1000).toISOString();
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    await expect(told(first, later(61))).rejects.toThrow(/its clock was ahead/);
    expect(await count(b, "peer_history")).toBe(0);
    await told(first, later(59));
    clock.advance(120);
    await told(second, clock.now);
    expect(
      await b.sql`SELECT epoch FROM conditions.peer_history WHERE peer_instance_id = ${A}`,
    ).toEqual([{ epoch: second }]);
  });

  it("is understood when it gives a reason this build does not know", async () => {
    await exchange.ask([HISTORY]);
    await exchange.round();
    const held = await exchange.grant(EVENTS);
    const { answer } = await exchange.check();
    const [result] = answer.results;
    // The end counts, and is as a denial: hidden, its history kept and asked about further on.
    const ended = ChecksAnswer.parse({
      ...answer,
      results: [{ ...result, status: "ended", reason: "moved_elsewhere" }],
    });
    await takeChecks(exchange.receiver, [held], ended);
    expect(await exchange.grants(true)).toMatchObject([
      { state: "closed", reason: "moved_elsewhere" },
    ]);
    expect(await count(b, "peer_event")).toBe(1);
  });

  it("is refused of a record under another source's id, sealed or not", async () => {
    await exchange.ask([CLOSURES]);
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const [interval] = answer.value.intervals;
    const [item] = interval?.items ?? [];
    if (item?.record === undefined) throw new Error("no record");
    const sealed = sealRecord(
      registry,
      { ...closure("n1", clock.now), id: `oc:situation:${FLOW}:n1` },
      { instanceId: A, revision: 1, recordedAt: clock.now },
    );
    if (!sealed.ok) throw new Error(JSON.stringify(sealed.issues));
    Object.assign(item, { record: sealed.value });
    // Nothing else on the page counts either, and the page is still the one waited for.
    expect(await exchange.land(held, request, answer.value)).toEqual({
      status: "malformed",
      reason: expect.stringMatching(/n1: .* is not one of/),
    });
    expect((await exchange.grant(EVENTS)).walk).toEqual(held.walk);
    expect(await count(b, "peer_record")).toBe(0);
  });

  it("is kept of an event as it was admitted, and refused where the grant has none", async () => {
    await publishCatalogue(a, {}, ["situation", "feature"]);
    await poll(a, FLOW, clock.now, { features: [site("s1", clock.now)] });
    await exchange.ask([HISTORY]);
    await exchange.walk(EVENTS);
    const held = await exchange.grant(EVENTS);
    const event = (await journalled()).find((e) => e["sourceId"] === EVENTS) as Rec;
    const record = event["record"] as Rec & { provenance: Rec };
    const at = { version: event["version"] as number, ordinal: event["ordinal"] as number };
    const told = (ordinal: number, over: Rec) => ({
      at: { version: at.version, ordinal },
      position: event["position"],
      operation: "create",
      class: "situation",
      id: record["id"],
      revision: 1,
      journalledAt: clock.now,
      record,
      ...over,
    });
    const reported = {
      ...record,
      provenance: { ...record.provenance, reporter: { keyId: "secret" } },
    };
    const request = {
      type: "EventsRequest",
      protocol: "0.4",
      origin: A,
      audience: B,
      grant: held.grant_id,
      generation: held.generation,
      epoch: held.epoch,
    };
    const page = {
      type: "EventsPage",
      protocol: "0.4",
      origin: A,
      audience: B,
      history: { epoch: held.epoch, startedAt: START },
      grant: held.grant_id,
      generation: held.generation,
      epoch: held.epoch,
      source: EVENTS,
      after: null,
      events: [
        told(1, { record: reported }),
        told(2, {
          operation: "delete",
          class: "feature",
          id: `oc:feature:${EVENTS}:s1`,
          reason: "withdrawn",
          record: undefined,
        }),
        told(3, {
          operation: "delete",
          id: `oc:situation:${FLOW}:n1`,
          reason: "withdrawn",
          record: undefined,
        }),
      ],
      gaps: [],
      through: { version: at.version, ordinal: 3 },
      more: false,
    };
    const land = (told: object) =>
      landEventsPage(exchange.receiver, held, request as never, told as never);
    expect(await land({ ...page, source: FLOW })).toMatchObject({ status: "malformed" });
    const landed = await land(page);
    if (landed.status !== "landed") throw new Error(JSON.stringify(landed));
    const rows = await b.sql<{ record_id: string; record: Rec | null }[]>`
      SELECT record_id, record FROM conditions.peer_event ORDER BY ordinal`;
    expect(JSON.stringify(rows)).not.toContain("secret");
    expect(rows).toMatchObject([{ record_id: id("n1"), record: { id: id("n1") } }]);
    expect(landed).toMatchObject({
      refused: expect.arrayContaining([
        expect.objectContaining({ reason: expect.stringMatching(/no events of feature/) }),
        expect.objectContaining({ reason: expect.stringMatching(/is not one of/) }),
      ]),
    });
  });

  it.each([
    ["leaves its first class out", (i: Rec[]) => i.slice(1), /leaves a class out/],
    ["ends before its last class", (i: Rec[]) => i.slice(0, -1), /before every class/],
    ["takes its classes in another order", (i: Rec[]) => [...i].reverse(), /leaves a class out/],
    ["skips a stretch", ([f, ...i]: Rec[]) => [{ ...f, after: 1 }, ...i], /leaves a stretch out/],
    ["repeats a stretch", ([f, ...i]: Rec[]) => [f, f, ...i], /leaves a stretch out/],
    [
      "states changes since nothing",
      (i: Rec[]) => i.map((x) => ({ ...x, mode: "changes" })),
      /since nothing/,
    ],
  ] as const)("is no answer when a page %s", async (_what, altered, reason) => {
    await poll(a, FLOW, clock.now, {
      features: [site("s1", clock.now), site("s2", clock.now)],
      observations: [speed("s1", 80, clock.now)],
    });
    await exchange.ask([
      {
        source: FLOW,
        coverage: { feature: "current", observation: "current" },
        properties: ["traffic.speed"],
      },
    ]);
    const { held, request, answer } = await exchange.fetchPage(FLOW);
    if (!answer.ok) throw new Error("refused");
    const intervals = altered(answer.value.intervals as never[] as Rec[]);
    expect(
      await exchange.land(held, request, { ...answer.value, intervals: intervals as never }),
    ).toEqual({ status: "malformed", reason: expect.stringMatching(reason) });
    expect(await count(b, "peer_record")).toBe(0);
    expect(await exchange.land(held, request, answer.value)).toMatchObject({ status: "landed" });
  });

  it("is asked for once of a selection configured twice", async () => {
    expect(await exchange.ask([CLOSURES, CLOSURES])).toMatchObject([
      { status: "taken" },
      { status: "held" },
    ]);
    expect(await count(b, "peer_grant")).toBe(1);
    expect(await count(a, "federation_grant")).toBe(1);
  });
});

it("names no source in its products that the peer is not offered, not even as where to go on", async () => {
  const names = Array.from({ length: 230 }, (_, i) => `aa-source-${String(i).padStart(3, "0")}`);
  await syncSources(a.sql, [...names, EVENTS].map((name) => source(name)) as never);
  await a.sql`
    INSERT INTO conditions.source_publication (source_id, version)
    SELECT id, 1 FROM conditions.source ON CONFLICT DO NOTHING`;
  const open = [names[3], names[150], names[151], EVENTS] as string[];
  const publisher = publisherOf(a, clock, { [B]: { sources: open } } as never);
  const seen: string[] = [];
  let pages = 0;
  for (let after: string | undefined, more = true; more; pages += 1) {
    const page = await readProducts(publisher, B, after);
    expect(JSON.stringify(page)).not.toMatch(/aa-source-(?!003|150|151)/);
    seen.push(...page.products.map((p) => p.source));
    after = page.next;
    more = after !== undefined;
  }
  expect(seen).toEqual(open);
  expect(pages).toBe(1);
});
