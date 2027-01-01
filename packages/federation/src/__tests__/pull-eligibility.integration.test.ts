/**
 * What a grant's holder may have is one question, whether a walk comes to a
 * record or the holder asks for it by its position.
 */
import { contentHash } from "@openconditions/model";
import { setPermissions } from "@openconditions/test-database";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Place, PROTOCOL_VERSION, type Selection } from "../contract/index.js";
import { readOutbox, wirePage } from "../outbox.js";
import { PAGE_BUDGET, readCurrentPage, readEvents } from "../publish/index.js";
import * as rows from "../publish/rows.js";
import { reclaimReceived } from "../receive/index.js";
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
  site,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let publisher: Instance;
let receiver: Instance;
let exchange: Exchange;

beforeAll(async () => {
  [publisher, receiver] = await Promise.all([
    startInstance(A, clock, { isolatedJournal: true }),
    startInstance(B, clock),
  ]);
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

describe("a change to the extras a source federates", () => {
  const display: Selection = {
    source: FLOW,
    coverage: { feature: "events", observation: "current" },
    properties: ["traffic.speed"],
  };
  const alerts: Selection = {
    ...display,
    uses: ["alerts"],
    coverage: {
      feature: "current",
      observation: "current",
    },
  };
  const policy = (extrasFederate: boolean) =>
    publishCatalogue(publisher, { [FLOW]: { extrasAllow: ["note"], extrasFederate } }, ["feature"]);
  const extras = { note: "sensor" };
  const alertsReader = () => {
    const other = new Exchange(exchange.publisher, exchange.receiver);
    other.grant = async () =>
      (await exchange.grants()).find((g) => g.selection.uses?.includes("alerts"))!;
    return other;
  };

  it.each([true, false])(
    "replaces both grants before reclamation when extrasFederate becomes %s",
    async (enabled) => {
      await policy(!enabled);
      const readings = 1001;
      await poll(publisher, FLOW, START, {
        features: [{ ...site("s0", START), extras }],
        observations: Array.from({ length: readings }, (_, i) => ({
          ...speed(`s${i}`, 50, START),
          extras,
        })),
      });
      const current = (use = "display") => receiver.sql<
        { id: string; note: string | null; hash: string }[]
      >`
        SELECT record->>'id' AS id, record #>> '{extras,note}' AS note, record->>'contentHash' AS hash
          FROM (SELECT record FROM conditions.peer_records(${START}, ${use})
                UNION ALL SELECT record FROM conditions.peer_readings(${START}, ${use})) r
         ORDER BY id`;
      const history = () => receiver.sql<{ record: Rec }[]>`
        SELECT record FROM conditions.peer_events(${START}) ORDER BY version, ordinal`;
      const walkBoth = async () => {
        expect(await exchange.walk(FLOW)).toMatchObject({ refused: [], written: readings + 1 });
        expect(await alertsReader().walk(FLOW)).toMatchObject({ refused: [], written: 0 });
        expect(await receiver.sql`SELECT count(*)::int AS n FROM conditions.peer_member`).toEqual([
          { n: 2 * (readings + 1) },
        ]);
      };
      await exchange.ask([display, alerts]);
      await walkBoth();
      await exchange.events(FLOW);
      const original = await exchange.grant(FLOW);
      const prior = await current();
      expect(prior).toHaveLength(readings + 1);
      expect(new Set(prior.map((r) => r.note))).toEqual(new Set([enabled ? null : extras.note]));
      const events = await history();
      expect(events).toMatchObject([{ record: { id: `oc:feature:${FLOW}:s0` } }]);
      expect(events[0]?.record["extras"]).toEqual(enabled ? undefined : extras);

      // No intervening poll, content write or cleanup. Both grants still reference the old bodies.
      await policy(enabled);
      expect(await exchange.ask([display, alerts])).toMatchObject([
        { status: "replaced" },
        { status: "replaced" },
      ]);
      expect(await current()).toEqual([]);
      await walkBoth();
      const replaced = await exchange.grant(FLOW);
      expect(replaced.epoch).toBe(original.epoch);
      expect(replaced.base_version).toBe(original.base_version);
      expect(replaced.terms.rights.digest).not.toBe(original.terms.rights.digest);
      expect(await history()).toEqual([]);
      await exchange.events(FLOW);
      const now = await current();
      expect(now).toHaveLength(readings + 1);
      expect(new Set(now.map((r) => r.note))).toEqual(new Set([enabled ? extras.note : null]));
      expect(now.every((r, i) => r.hash !== prior[i]?.hash)).toBe(true);
      expect(await current("alerts")).toEqual(now);
      expect(
        await receiver.sql`
        SELECT (SELECT count(*)::int FROM conditions.peer_record) AS records,
               (SELECT count(*)::int FROM conditions.peer_series) AS series,
               (SELECT count(*)::int FROM conditions.peer_reading) AS readings`,
      ).toEqual([{ records: 1, series: readings, readings }]);
      // A lift cannot fill in what was never journalled. A withdrawal strips the retained event.
      const replayed = await history();
      expect(replayed).toHaveLength(1);
      expect(replayed[0]?.record).not.toHaveProperty("extras");
      await clear(receiver);
      const fresh = new Exchange(exchange.publisher, receiverOf(receiver, clock));
      await fresh.ask([display]);
      await fresh.round();
      expect(await current()).toEqual(now);
      expect(await history()).toEqual(replayed);
    },
    60_000,
  );

  it("rejects a conflicting body at the same version under a second grant of the same projection", async () => {
    await policy(true);
    await poll(publisher, FLOW, START, { features: [{ ...site("s0", START), extras }] });
    await exchange.ask([display, alerts]);
    await exchange.walk(FLOW);
    const { held, request, answer } = await alertsReader().fetchPage(FLOW);
    if (!answer.ok) throw new Error("refused");
    const changed = structuredClone(answer.value);
    const record = changed.intervals.flatMap((interval) => interval.items)[0]!.record;
    record["extras"] = { note: "different" };
    record["contentHash"] = contentHash(record);
    expect(await exchange.land(held, request, changed)).toEqual({
      status: "malformed",
      reason: "different records at the same publication version",
    });
    expect(await exchange.land(held, request, answer.value)).toMatchObject({
      status: "landed",
      refused: [],
      written: 0,
    });
  });
});

describe("the two sides of an ordered event", () => {
  it("keeps a gap-only history and its cursor across ordinary release", async () => {
    const history = { source: EVENTS, coverage: { situation: "events" } } as const;
    await setPermissions(publisher.sql, EVENTS, { derive: "yes" });
    await poll(publisher, EVENTS, clock.now, { situations: [derived("private")] });
    await setPermissions(publisher.sql, EVENTS, { derive: "no" });
    await exchange.ask([history]);
    await exchange.round();
    const before = await exchange.grant(EVENTS);
    expect(before.event_version).not.toBeNull();
    expect(await receiver.sql`SELECT 1 FROM conditions.peer_event`).toEqual([]);
    await exchange.ask([]);
    expect(await reclaimReceived(receiver.sql, { now: clock.now })).toMatchObject({
      gaps: 0,
      grants: 0,
    });
    await exchange.ask([history]);
    expect(await exchange.grant(EVENTS)).toMatchObject({
      event_version: before.event_version,
      event_ordinal: before.event_ordinal,
    });
    await exchange.check();
    await exchange.walk(EVENTS);
    expect(await receiver.sql`SELECT reason FROM conditions.peer_event_gaps(${clock.now})`).toEqual(
      [{ reason: "unproven" }],
    );
  });

  it("replays a changed projection without exposing the old bodies, ends or gaps", async () => {
    const history = { source: EVENTS, coverage: { situation: "events" } } as const;
    await setPermissions(publisher.sql, EVENTS, { derive: "yes" });
    const direct = closure("direct", clock.now);
    await poll(publisher, EVENTS, clock.now, { situations: [derived("private"), direct] });
    await poll(publisher, EVENTS, clock.advance(10), { situations: [direct] });
    await exchange.ask([history]);
    await exchange.round();
    await exchange.controls();
    const before = await exchange.grant(EVENTS);
    const visible = (instance: Instance, purpose: string) => instance.sql`
      SELECT operation, record_id, record FROM conditions.peer_events(${clock.now},'display',${purpose})
       ORDER BY version, ordinal`;
    const gaps = (instance: Instance) => instance.sql`
      SELECT reason, after_version, after_ordinal, through_version, through_ordinal
        FROM conditions.peer_event_gaps(${clock.now}) ORDER BY after_version, after_ordinal`;
    expect(await visible(receiver, "read")).toHaveLength(3);
    expect(await visible(receiver, "share")).toContainEqual(
      expect.objectContaining({ operation: "delete", record_id: `oc:situation:${EVENTS}:private` }),
    );
    await setPermissions(publisher.sql, EVENTS, { derive: "no" });
    await exchange.ask([history]);
    const changed = await exchange.grant(EVENTS);
    expect(changed).toMatchObject({
      ref: before.ref,
      grant_id: before.grant_id,
      epoch: before.epoch,
      event_version: null,
      event_ordinal: null,
      control_version: before.control_version,
      control_ordinal: before.control_ordinal,
    });
    expect(changed.generation).toBeGreaterThan(before.generation);
    expect((await exchange.check()).due).toMatchObject([{ events: true }]);
    await exchange.walk(EVENTS);
    expect(await visible(receiver, "read")).toEqual([]);
    expect(await visible(receiver, "share")).toEqual([]);
    expect(await receiver.sql`SELECT id FROM conditions.peer_situations(${clock.now})`).toEqual([
      { id: direct["id"] },
    ]);
    await exchange.events(EVENTS);
    const replayed = await exchange.grant(EVENTS);
    const expected = await visible(receiver, "read");
    const missing = await gaps(receiver);
    expect(expected).toMatchObject([{ operation: "create", record_id: direct["id"] }]);
    expect(missing.map((gap) => gap["reason"])).toEqual(["unproven", "unproven"]);
    expect(await visible(receiver, "share")).toEqual(expected);
    expect(replayed.event_version).toBe(before.event_version);
    // Reclaimed rows cannot delete the replacement at the same event position.
    expect((await reclaimReceived(receiver.sql, { now: clock.now, batch: 2 })).events).toBe(2);
    expect((await reclaimReceived(receiver.sql, { now: clock.now, batch: 2 })).events).toBe(1);
    expect(await visible(receiver, "read")).toEqual(expected);
    await clear(receiver);
    const fresh = new Exchange(exchange.publisher, receiverOf(receiver, clock));
    await fresh.ask([history]);
    await fresh.round();
    expect(await fresh.grant(EVENTS)).toMatchObject({
      event_version: replayed.event_version,
      event_ordinal: replayed.event_ordinal,
    });
    expect(await visible(receiver, "read")).toEqual(expected);
    expect(await visible(receiver, "share")).toEqual(expected);
    expect(await gaps(receiver)).toEqual(missing);
    await setPermissions(publisher.sql, EVENTS, { derive: "yes" });
    await fresh.ask([history]);
    await fresh.round();
    expect(await gaps(receiver)).toEqual([]);
    expect(await visible(receiver, "read")).toHaveLength(3);
  });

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
