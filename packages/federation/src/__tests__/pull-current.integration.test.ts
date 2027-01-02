import { publishSources, tombstoneRecords, writeSnapshotIn } from "@openconditions/storage";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { reclaimReceived, takeChecks } from "../receive/index.js";
import {
  A,
  B,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  expected,
  FIRST_VERSION,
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
  spaces,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let a: Instance;
let b: Instance;
let exchange: Exchange;

const NL: [number, number, number, number] = [3.2, 50.7, 7.3, 53.6];
const AMSTERDAM: [number, number, number, number] = [4.7, 52.2, 5.1, 52.5];
const CALIFORNIA: [number, number, number, number] = [-124.5, 32.5, -114.1, 42];

const speeds = (area?: Selection["area"]): Selection => ({
  source: FLOW,
  coverage: { observation: "current" },
  properties: ["traffic.speed"],
  ...(area === undefined ? {} : { area }),
});

const closures = (area?: Selection["area"], over: Partial<Selection> = {}): Selection => ({
  source: EVENTS,
  coverage: { situation: "current" },
  ...(area === undefined ? {} : { area }),
  ...over,
});

const count = async (instance: Instance, table: string) => {
  const [row] = await instance.sql.unsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM conditions.${table}`,
  );
  return row?.n ?? 0;
};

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
});

const sameAs = async (cls: "situation" | "observation" | "feature", source: string, opts = {}) => {
  const want = await expected(a, cls, source, clock.now, opts);
  const have = await shown(b, cls, clock.now);
  expect(have).toEqual(want);
  return have.size;
};

describe("what holds now", () => {
  it("refuses an incomplete or contradictory check before applying even the first answer", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("kept", START)] });
    await poll(a, FLOW, clock.now, { observations: [speed("s1", 50, START)] });
    await exchange.ask([closures(), speeds()]);
    await exchange.round();
    const { answer } = await exchange.check();
    const held = await exchange.grants();
    expect(held).toHaveLength(2);
    const [one, two] = answer.results;
    const end = { ...one!, status: "ended" as const, reason: "withdrawn" as const };
    const other = { ...two!, grant: crypto.randomUUID() };
    for (const results of [[end], [end, one!], [end, other], [end, two!, other]]) {
      await expect(takeChecks(exchange.receiver, held, { ...answer, results })).rejects.toThrow(
        "one check result for every grant",
      );
      expect(await exchange.grants(true)).toEqual(held);
      expect((await shown(b, "situation", clock.now)).size).toBe(1);
    }
    expect((await exchange.check()).due).toEqual([]);
  });

  it("keeps membership and progress intact after an end or renewal beyond its interval", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("kept", START)] });
    await exchange.ask([closures()]);
    const { pages } = await exchange.walk(EVENTS);
    const at = pages[0]!.intervals[0]!.items[0]!.at;
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const page = answer.value;
    const interval = {
      class: "situation" as const,
      mode: "changes" as const,
      items: [],
      after: 0,
      through: at - 1,
    };
    const before = await b.sql`SELECT * FROM conditions.peer_member`;
    for (const over of [{ ends: [at] }, { renewals: [{ expiresAt: START, at: [at] }] }]) {
      const wrong = { ...page, intervals: [{ ...interval, ...over }] };
      expect(await exchange.land(held, request, wrong)).toMatchObject({ status: "malformed" });
      expect(await b.sql`SELECT * FROM conditions.peer_member`).toEqual(before);
      expect(await exchange.grant(EVENTS)).toEqual(held);
    }
    expect(await exchange.land(held, request, page)).toMatchObject({
      status: "landed",
      done: true,
    });
  });

  it("gives a matching subscriber the current readings, a disjoint one nothing, and journals no reading", async () => {
    const sites = Array.from({ length: 90 }, (_, i) => [`s${i}`, 4.75 + i * 0.01] as const);
    await poll(a, FLOW, clock.now, {
      features: sites.map(([id, lon]) => site(id, clock.now, lon)),
    });
    const at = (value: number) => sites.map(([id, lon]) => speed(id, value, clock.now, { lon }));
    await poll(a, FLOW, clock.now, { observations: at(80) }, { complete: false });

    const c = new Exchange(publisherOf(a, clock, { [B]: {}, "c.example.org": {} }), {
      ...receiverOf(b, clock),
      localInstanceId: "c.example.org",
    });
    await exchange.ask([speeds(NL)]);
    const first = await exchange.walk(FLOW);
    expect(first.refused).toEqual([]);
    expect(await sameAs("observation", FLOW, { area: NL, properties: ["traffic.speed"] })).toBe(90);

    for (let i = 1; i <= 3; i += 1) {
      clock.advance(60);
      await poll(a, FLOW, clock.now, { observations: at(80 + i) }, { complete: false });
      await exchange.round();
      await sameAs("observation", FLOW, { area: NL, properties: ["traffic.speed"] });
    }
    expect(await count(a, "federation_outbox")).toBe(0);

    // The disjoint subscriber: answered from the index, no reading examined for it.
    await clear(b);
    await c.ask([speeds(CALIFORNIA)]);
    const walked = await c.walk(FLOW);
    expect(walked.pages).toHaveLength(1);
    expect(walked.pages[0]?.intervals.flatMap((i) => i.items)).toEqual([]);
    clock.advance(60);
    await poll(a, FLOW, clock.now, { observations: at(99) }, { complete: false });
    const { answer, due } = await c.check();
    expect(answer.results[0]).toMatchObject({ status: "unchanged" });
    expect(answer.results[0]?.base).toBeDefined();
    expect(due).toEqual([]);
    expect((await shown(b, "observation", clock.now)).size).toBe(0);
  });

  it("sends only what changed, ends what was withdrawn and says nothing of what came and went between", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: Array.from({ length: 100 }, (_, i) => closure(`e${i}`, clock.now)),
    });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    const kept = Array.from({ length: 99 }, (_, i) =>
      closure(`e${i}`, clock.now, i === 5 ? { headline: [{ lang: "en", text: "changed" }] } : {}),
    );
    await poll(a, EVENTS, clock.now, { situations: [...kept, closure("brief", clock.now)] });
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [...kept, closure("new", clock.now)] });
    const walked = await exchange.walk(EVENTS);
    const said = walked.pages.flatMap((p) => p.intervals);
    expect(said.map((i) => i.mode)).toEqual(["changes"]);
    expect(
      said.flatMap((i) =>
        i.items.map((item) => (item.record["provenance"] as { recordId: string }).recordId),
      ),
    ).toEqual(["e5", "new"]);
    // e99 ended. "brief" was never the subscriber's to know of.
    expect(said.flatMap((i) => i.ends ?? [])).toHaveLength(1);
    expect(walked).toMatchObject({ written: 2, ended: 1 });
    expect(await sameAs("situation", EVENTS)).toBe(100);
    expect(await count(b, "peer_record")).toBe(100);
  });

  it("answers an unchanged source without a page, and only its own polls extend what it said", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("e1", clock.now)] });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    const polled = clock.now;
    clock.advance(600);
    const { answer, due } = await exchange.check();
    expect(answer.results[0]).toMatchObject({ status: "unchanged", version: FIRST_VERSION });
    expect(due).toEqual([]);
    expect((await exchange.grant(EVENTS)).polled_at?.toISOString()).toBe(polled);
    // The publisher went on being asked; its source did not go on answering.
    clock.advance(7200);
    await exchange.check();
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    await poll(a, EVENTS, clock.now, { situations: [closure("e1", clock.now)] });
    await exchange.check();
    expect((await shown(b, "situation", clock.now)).size).toBe(1);
  });

  it("retires a record that moved out of the area without a word of where it went", async () => {
    const around = (move: boolean) =>
      Array.from({ length: 40 }, (_, i) =>
        closure(`m${i}`, clock.now, i === 7 && move ? { lon: 5.9, lat: 51.9 } : { lon: 4.9 }),
      );
    await poll(a, EVENTS, clock.now, { situations: around(false) });
    await exchange.ask([closures(AMSTERDAM)]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: around(true) });
    const walked = await exchange.walk(EVENTS);
    const text = JSON.stringify(walked.pages);
    expect(text).not.toContain("5.9");
    expect(text).not.toContain(`${EVENTS}:m7"`);
    const intervals = walked.pages.flatMap((p) => p.intervals);
    expect(intervals.flatMap((i) => i.ends ?? [])).toEqual([]);
    expect(intervals.map((i) => i.mode)).toEqual(["whole", "changes"]);
    expect(walked.written).toBe(0);
    expect(await sameAs("situation", EVENTS, { area: AMSTERDAM })).toBe(39);
    // It comes back as what it is.
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: around(false) });
    await exchange.walk(EVENTS);
    expect(await sameAs("situation", EVENTS, { area: AMSTERDAM })).toBe(40);
  });

  it("lets a trail through by its line, not by the box around it", async () => {
    const line = (coordinates: number[][]) => ({
      location: {
        geometry: { type: "LineString", coordinates },
        extent: "linear",
        geometryOrigin: "source",
        fuzziness: "exact",
      },
    });
    await poll(a, EVENTS, clock.now, {
      situations: [
        closure(
          "around",
          clock.now,
          line([
            [4.0, 52.0],
            [4.0, 53.0],
            [6.0, 53.0],
          ]),
        ),
        closure(
          "through",
          clock.now,
          line([
            [4.0, 52.3],
            [6.0, 52.4],
          ]),
        ),
      ],
    });
    await exchange.ask([closures(AMSTERDAM)]);
    await exchange.walk(EVENTS);
    expect([...(await shown(b, "situation", clock.now)).keys()]).toEqual([
      `oc:situation:${EVENTS}:through`,
    ]);
    await sameAs("situation", EVENTS, { area: AMSTERDAM });
  });

  it("takes over no word that a crowd report may steer traffic", async () => {
    const draft = closure("seen", clock.now);
    const report = {
      ...draft,
      id: `oc:situation:${A}:seen`,
      provenance: {
        ...(draft["provenance"] as Rec),
        sourceId: "crowd",
        origin: "crowd",
        privacy: { class: "crowd_pseudonym" },
      },
    };
    await publishSources(a.sql, ["crowd"], (publication) =>
      writeSnapshotIn(
        publication,
        "crowd",
        { situations: [report] },
        { registry, instanceId: A, now: clock.now, complete: false },
      ),
    );
    await a.sql`
      UPDATE conditions.situation SET evidence_state = 'corroborated', confidence_score = 0.9,
        corroborations = 3, routing_eligible = true`;
    await exchange.ask([{ source: "crowd", coverage: { situation: "current" } }]);
    const { pages } = await exchange.walk("crowd");
    const sent = pages.flatMap((p) => p.intervals.flatMap((i) => i.items));
    expect(sent[0]?.record).toMatchObject({ evidence: { routingEligible: true } });
    const [record] = [...(await shown(b, "situation", clock.now)).values()];
    expect(record?.["evidence"]).toEqual({
      state: "corroborated",
      confidenceScore: 0.9,
      corroborations: 3,
      routingEligible: false,
    });
  });

  it("tells evidence apart at one revision", async () => {
    // A lifetime moved without a new revision: the record is the same, its deadline is not.
    const until = (minutes: number) => new Date(Date.parse(START) + minutes * 60_000).toISOString();
    await poll(a, EVENTS, clock.now, {
      situations: [closure("w", clock.now, { expiresAt: until(30) })],
    });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    await poll(a, EVENTS, clock.now, {
      situations: [closure("w", clock.now, { expiresAt: until(10) })],
    });
    await exchange.round();
    expect((await shown(b, "situation", until(9))).size).toBe(1);
    expect((await shown(b, "situation", until(11))).size).toBe(0);
  });
});

describe("a walk", () => {
  const few = { rows: 3, items: 3, bytes: 900_000, ms: 60_000 };

  it("finishes with exactly what it began with while rows keep arriving, and the next picks them up", async () => {
    const some = (n: number) => Array.from({ length: n }, (_, i) => closure(`g${i}`, clock.now));
    await poll(a, EVENTS, clock.now, { situations: some(5) });
    await exchange.ask([closures()]);
    let total = 5;
    const walked = await exchange.walk(EVENTS, {
      budget: few,
      between: async () => {
        total += 4;
        clock.advance(1);
        await poll(a, EVENTS, clock.now, { situations: some(total) });
      },
    });
    expect(walked.pages).toHaveLength(2);
    expect(walked.written).toBe(5);
    await exchange.walk(EVENTS);
    expect(await sameAs("situation", EVENTS)).toBe(total);
  });

  it("goes on from the page that was lost, and lands no page twice", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: Array.from({ length: 6 }, (_, i) => closure(`l${i}`, clock.now)),
    });
    await exchange.ask([closures()]);
    const first = await exchange.fetchPage(EVENTS, few);
    if (!first.answer.ok) throw new Error("refused");
    // The answer is lost: the same page is asked for again.
    const again = await exchange.fetchPage(EVENTS, few);
    if (!again.answer.ok) throw new Error("refused");
    expect(again.request).toEqual(first.request);
    expect(await exchange.land(again.held, again.request, again.answer.value)).toMatchObject({
      status: "landed",
      written: 3,
    });
    expect(await exchange.land(first.held, first.request, first.answer.value)).toEqual({
      status: "stale",
    });
    expect(await count(b, "peer_record")).toBe(3);
    await exchange.walk(EVENTS, { budget: few });
    expect(await sameAs("situation", EVENTS)).toBe(6);
  });

  it("shows nothing of a source until all of it was read", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: Array.from({ length: 6 }, (_, i) => closure(`p${i}`, clock.now)),
    });
    await exchange.ask([closures()]);
    const { held, request, answer } = await exchange.fetchPage(EVENTS, few);
    if (!answer.ok) throw new Error("refused");
    await exchange.land(held, request, answer.value);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });

  it("rolls back a page's records with its progress", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("r1", clock.now)] });
    await exchange.ask([closures()]);
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    await b.sql.unsafe(`
      CREATE FUNCTION conditions.refuse_progress() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN IF NEW.base IS NOT NULL THEN RAISE EXCEPTION 'lost'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER refuse_progress BEFORE UPDATE ON conditions.peer_grant
        FOR EACH ROW EXECUTE FUNCTION conditions.refuse_progress()`);
    try {
      await expect(exchange.land(held, request, answer.value)).rejects.toThrow("lost");
    } finally {
      await b.sql.unsafe("DROP FUNCTION conditions.refuse_progress CASCADE");
    }
    expect(await count(b, "peer_record")).toBe(0);
    expect(await exchange.land(held, request, answer.value)).toMatchObject({
      written: 1,
      done: true,
    });
  });

  it("covers a change behind the walk with the next one, from the version the first began at", async () => {
    const all = (headline: string) =>
      Array.from({ length: 6 }, (_, i) =>
        closure(`c${i}`, clock.now, i === 0 ? { headline: [{ lang: "en", text: headline }] } : {}),
      );
    await poll(a, EVENTS, clock.now, { situations: all("first") });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS, {
      budget: few,
      between: async () => {
        clock.advance(1);
        await poll(a, EVENTS, clock.now, { situations: all("second") });
      },
    });
    expect((await exchange.grant(EVENTS)).base_version).toBe(FIRST_VERSION);
    const next = await exchange.walk(EVENTS);
    expect(next.written).toBe(1);
    await sameAs("situation", EVENTS);
  });

  it("reads everything again once a cleanup deleted how rows ended", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: Array.from({ length: 4 }, (_, i) => closure(`q${i}`, clock.now)),
    });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    await poll(a, EVENTS, clock.now, { situations: [closure("q0", clock.now)] });
    // The ended rows are purged before the subscriber asked again.
    await publishSources(a.sql, [EVENTS], async (publication) => {
      await publication.tx`DELETE FROM conditions.situation WHERE tombstoned_at IS NOT NULL`;
      await publication.forget(EVENTS, FIRST_VERSION + 1);
    });
    const walked = await exchange.walk(EVENTS);
    expect(walked.pages.flatMap((p) => p.intervals.map((i) => i.mode))).toEqual(["whole"]);
    expect(walked).toMatchObject({ written: 0, ended: 3 });
    expect(await sameAs("situation", EVENTS)).toBe(1);
  });

  it("bounds reclaim of gaps and never cascades through a closed grant's remaining gaps", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("kept", START)] });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    await b.sql`
      INSERT INTO conditions.peer_event_gap
        (grant_ref, epoch, after_version, after_ordinal, through_version, through_ordinal, reason, noted_at)
      SELECT ref, epoch, n, 0, n, 1, 'unproven', ${clock.now}::timestamptz
        FROM conditions.peer_grant CROSS JOIN generate_series(1, 2001) n`;
    await b.sql`UPDATE conditions.peer_grant SET state = 'closed', reason = 'released', closed_at = ${clock.now}`;
    const reclaim = (origin: string) =>
      reclaimReceived(b.sql, { origin, now: clock.now, batch: 1000 });
    // Ordinary release preserves the gap until its 37-day event window expires.
    clock.advance(37 * 86_400);
    expect(await reclaim(A)).toMatchObject({ grants: 0, gaps: 0 });
    expect(await count(b, "peer_event_gap")).toBe(2001);
    clock.advance(1);
    expect((await reclaim("other.example.org")).grants).toBe(0);
    expect(await count(b, "peer_event_gap")).toBe(2001);
    expect((await reclaim(A)).grants).toBe(0);
    expect(await count(b, "peer_event_gap")).toBe(1001);
    expect((await reclaim(A)).grants).toBe(0);
    expect(await count(b, "peer_event_gap")).toBe(1);
    expect((await reclaim(A)).grants).toBe(1);
    expect(await count(b, "peer_event_gap")).toBe(0);
  });

  it("hides a large interval difference without updating its tail and reclaims it in bounded calls", async () => {
    await poll(a, EVENTS, clock.now, { situations: [closure("kept", clock.now)] });
    await exchange.ask([closures()]);
    const initial = (await exchange.walk(EVENTS)).pages[0]!.intervals[0]!;
    // Seed a long stretch the publisher no longer has, beyond the one remaining record.
    await b.sql`
      WITH extra AS (
        INSERT INTO conditions.peer_record
          (class,origin,source_id,projection,record_id,epoch,version,digest,received_at,kind,domain,record_origin,record)
        SELECT class,origin,source_id,projection,record_id || n,epoch,version,digest,received_at,kind,domain,record_origin,
               jsonb_set(record,'{id}',to_jsonb(record_id || n))
          FROM conditions.peer_record CROSS JOIN generate_series(1,5001) n
        RETURNING ref
      )
      INSERT INTO conditions.peer_member(grant_ref,item,position,body_version,shared_version,baseline,class)
      SELECT grant_ref,extra.ref,position + row_number() OVER (),body_version,shared_version,baseline,class
        FROM conditions.peer_member CROSS JOIN extra`;
    const { held, request, answer } = await exchange.fetchPage(EVENTS);
    if (!answer.ok) throw new Error("refused");
    const page = answer.value;
    const interval = page.intervals[0]!;
    const whole = { ...initial, through: interval.through + 5001 };
    const landed = await exchange.land(held, request, { ...page, intervals: [whole] });
    expect(landed).toMatchObject({ status: "landed", done: false });
    expect((await exchange.grant(EVENTS)).state).toBe("pending");
    expect(await count(b, "peer_member")).toBe(5002);
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
    expect(await reclaimReceived(b.sql, { now: clock.now, batch: 100 })).toMatchObject({
      members: 100,
      records: 100,
    });
    await exchange.walk(EVENTS);
    expect(await sameAs("situation", EVENTS)).toBe(1);
    expect(await reclaimReceived(b.sql, { now: clock.now, batch: 100 })).toMatchObject({
      members: 100,
      records: 100,
    });
    expect(await sameAs("situation", EVENTS)).toBe(1);
    // The first unordered batch can include the one record that the
    // intervening walk takes up again.
    const obsolete = (await count(b, "peer_member")) - 1;
    expect([4801, 4802]).toContain(obsolete);
    expect(
      await reclaimReceived(b.sql, { now: clock.now, batch: 1000, historyBudgetMs: 30_000 }),
    ).toMatchObject({ members: obsolete, records: obsolete });
    expect(await count(b, "peer_member")).toBe(1);
    expect(await sameAs("situation", EVENTS)).toBe(1);
  });

  it("hides a scope that became empty at once", async () => {
    await poll(a, EVENTS, clock.now, {
      situations: [closure("z1", clock.now), closure("z2", clock.now)],
    });
    await exchange.ask([closures(AMSTERDAM)]);
    await exchange.walk(EVENTS);
    clock.advance(60);
    await publishSources(a.sql, [EVENTS], (publication) =>
      tombstoneRecords(
        publication,
        EVENTS,
        "situation",
        [`oc:situation:${EVENTS}:z1`, `oc:situation:${EVENTS}:z2`],
        "withdrawn",
        { registry, now: clock.now },
      ),
    );
    await exchange.round();
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });
});

describe("time", () => {
  it("takes a reading dated ahead once its time has come, though nothing is written then", async () => {
    await poll(a, FLOW, clock.now, { features: [site("s1", clock.now)] });
    const ahead = new Date(Date.parse(clock.now) + 600_000).toISOString();
    await poll(
      a,
      FLOW,
      clock.now,
      { observations: [speed("s1", 50, clock.now), speed("s2", 70, ahead)] },
      { complete: false },
    );
    await exchange.ask([speeds()]);
    const walked = await exchange.walk(FLOW);
    expect(walked.written).toBe(1);
    expect(walked.pages.at(-1)?.done?.boundary).toBe(
      new Date(Date.parse(ahead) - 60_000).toISOString(),
    );
    clock.advance(300);
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
    clock.advance(240);
    expect((await exchange.check()).answer.results[0]?.status).toBe("changed");
    const later = await exchange.walk(FLOW);
    expect(later.written).toBe(1);
    expect(later.pages.flatMap((p) => p.intervals.flatMap((i) => i.items))).toHaveLength(1);
    expect(await sameAs("observation", FLOW, { properties: ["traffic.speed"] })).toBe(2);
  });

  it("ends a reading replaced by one that is yet to begin, as a fresh read leaves it out", async () => {
    await poll(a, FLOW, clock.now, { observations: [speed("s1", 50, clock.now)] });
    await exchange.ask([speeds()]);
    await exchange.walk(FLOW);
    expect(await sameAs("observation", FLOW, { properties: ["traffic.speed"] })).toBe(1);

    const ahead = new Date(Date.parse(clock.advance(120)) + 300_000).toISOString();
    await poll(a, FLOW, clock.now, { observations: [speed("s1", 70, ahead)] });
    const due = await exchange.round();
    expect(due).toMatchObject([{ walk: true }]);
    expect(await sameAs("observation", FLOW, { properties: ["traffic.speed"] })).toBe(0);

    clock.advance(280);
    await exchange.round();
    expect(await sameAs("observation", FLOW, { properties: ["traffic.speed"] })).toBe(1);
  });

  it("keeps a reading's validity hard without requiring its siblings to renew by that time", async () => {
    const until = "2026-10-01T10:01:30.000Z";
    const expiresAt = "2026-10-01T10:03:00.000Z";
    const freshness = { fetchedAt: START, expiresAt };
    await poll(a, FLOW, START, {
      observations: [
        { ...speed("brief", 40, START), freshness, validUntil: until },
        { ...speed("lasting", 50, START), freshness, validUntil: "2026-10-01T10:05:00.000Z" },
      ],
    });
    exchange.receiver.scheduled = true;
    await exchange.ask([speeds()]);
    await exchange.walk(FLOW);
    expect((await exchange.grant(FLOW)).deadline_at).toEqual(new Date(expiresAt));
    const readings = (at: string) =>
      b.sql`SELECT value_num, expires_at FROM conditions.peer_readings(${at}) ORDER BY value_num`;
    const lasting = { value_num: 50, expires_at: new Date(expiresAt) };
    expect(await readings(START)).toEqual([
      { value_num: 40, expires_at: new Date(until) },
      lasting,
    ]);
    expect(await readings(until)).toEqual([lasting]);
    expect(await readings(expiresAt)).toEqual([]);
  });

  it("stops scheduling renewal when the next expiry reaches the warning's stated end", async () => {
    const end = "2026-10-01T10:03:30.000Z";
    const warnings = (expiresAt: string) => [
      closure("brief", START, {
        validity: { status: "active", start: START, end },
        expiresAt: expiresAt < end ? expiresAt : end,
      }),
      closure("lasting", START, { expiresAt }),
    ];
    const first = "2026-10-01T10:03:00.000Z";
    const next = "2026-10-01T10:05:00.000Z";
    exchange.receiver.scheduled = true;
    await poll(a, EVENTS, START, { situations: warnings(first) });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    expect((await exchange.grant(EVENTS)).deadline_at).toEqual(new Date(first));
    await poll(a, EVENTS, clock.advance(120), { situations: warnings(next) });
    const renewed = await exchange.walk(EVENTS);
    expect(renewed.written).toBe(0);
    expect((await exchange.grant(EVENTS)).deadline_at).toEqual(new Date(next));
    expect((await shown(b, "situation", clock.now)).size).toBe(2);
    expect([...(await shown(b, "situation", end)).keys()]).toEqual([
      `oc:situation:${EVENTS}:lasting`,
    ]);
    expect((await shown(b, "situation", next)).size).toBe(0);
  });

  it("renews warnings without sending or writing one again, and lets them run out when the source is silent", async () => {
    const warnings = () => {
      const expiresAt = new Date(Date.parse(clock.now) + 180_000).toISOString();
      return ["w1", "w2"].map((id) => closure(id, clock.now, { expiresAt }));
    };
    await poll(a, EVENTS, clock.now, { situations: warnings() });
    await exchange.ask([closures()]);
    await exchange.walk(EVENTS);
    const digests =
      await b.sql`SELECT ref, version, digest, received_at FROM conditions.peer_record ORDER BY ref`;
    for (let i = 0; i < 9; i += 1) {
      clock.advance(120);
      await poll(a, EVENTS, clock.now, { situations: warnings() });
      clock.advance(10);
      await exchange.round();
      const rows = await b.sql<{ expires_at: Date }[]>`
        SELECT expires_at FROM conditions.peer_records(${clock.now})`;
      const [own] = await a.sql<{ expires_at: Date }[]>`
        SELECT expires_at FROM conditions.situation LIMIT 1`;
      expect(rows.map((r) => r.expires_at)).toEqual([own?.expires_at, own?.expires_at]);
      clock.advance(-10);
    }
    expect(
      await b.sql`SELECT ref, version, digest, received_at FROM conditions.peer_record ORDER BY ref`,
    ).toEqual(digests);
    clock.advance(179);
    await exchange.check();
    expect((await shown(b, "situation", clock.now)).size).toBe(2);
    clock.advance(1);
    await exchange.check();
    expect((await shown(b, "situation", clock.now)).size).toBe(0);
  });

  it("deletes what lapsed a day ago, and has it sent again if it is renewed after all", async () => {
    const until = (hours: number) =>
      new Date(Date.parse(clock.now) + hours * 3_600_000).toISOString();
    const drafts = (hours: number) => ({
      situations: [
        closure("lasting", START),
        closure("short", START, { expiresAt: until(hours) }),
        closure("renewed", START, { expiresAt: until(1) }),
      ],
    });
    const reading = (i: number): Rec => {
      const draft = speed(`s${i}`, 50, clock.now);
      return { ...draft, freshness: { fetchedAt: clock.now, expiresAt: until(1) } };
    };
    const held = async () => {
      const [row] = await b.sql<{ records: number; series: number; readings: number }[]>`
        SELECT (SELECT count(*)::int FROM conditions.peer_record) AS records,
               (SELECT count(*)::int FROM conditions.peer_series) AS series,
               (SELECT count(*)::int FROM conditions.peer_reading) AS readings`;
      return row;
    };
    await poll(a, EVENTS, clock.now, drafts(1));
    await poll(a, FLOW, clock.now, { observations: [reading(0)] }, { complete: false });
    await exchange.ask([closures(), speeds()]);
    await exchange.round();
    // Each reading is of a place of its own, as a detection is: nothing ever replaces it.
    for (let hour = 1; hour <= 30; hour += 1) {
      clock.advance(3600);
      await poll(a, FLOW, clock.now, { observations: [reading(hour)] }, { complete: false });
      await exchange.round();
      await reclaimReceived(b.sql, { now: clock.now, batch: 2 });
      if (hour === 20) expect(await held()).toEqual({ records: 3, series: 21, readings: 21 });
    }
    expect(await held()).toEqual({ records: 1, series: 26, readings: 26 });
    await poll(a, EVENTS, clock.now, drafts(2));
    await exchange.round();
    await exchange.round();
    clock.advance(60);
    expect(await held()).toMatchObject({ records: 3 });
    expect((await shown(b, "situation", clock.now)).size).toBe(3);
  });

  it("ends a state of a source polled daily an hour after the last answered check", async () => {
    await poll(
      a,
      PARKING,
      clock.now,
      { observations: [spaces("p1", 10, START)] },
      { statesComplete: true },
    );
    await a.sql`
      UPDATE conditions.source_endpoint SET cadence_sec = 86400,
             readings_until = accepted_at + interval '2 days' WHERE source_id = ${PARKING}`;
    await exchange.ask([
      { source: PARKING, coverage: { observation: "current" }, properties: ["parking.available"] },
    ]);
    await exchange.walk(PARKING);
    const [grant] = await b.sql<{ silent: Date }[]>`
      SELECT shown_until AS silent FROM conditions.peer_grant`;
    const end = grant!.silent.toISOString();
    expect(end).toBe("2026-10-01T11:00:00.000Z");
    const [row] = await b.sql<{ until: Date; record: Record<string, unknown> }[]>`
      SELECT expires_at AS until, record FROM conditions.peer_readings(${clock.now})`;
    expect(row?.until.toISOString()).toBe(end);
    expect(row?.record).toMatchObject({ validUntil: end, freshness: { expiresAt: end } });
  });

  it("holds a parking state only while the source's own polls carry it", async () => {
    const car = (value1: number, value2: number) => ({
      observations: [spaces("p1", value1, START), spaces("p2", value2, START)],
    });
    await poll(a, PARKING, clock.now, car(10, 20), { statesComplete: true });
    await exchange.ask([
      { source: PARKING, coverage: { observation: "current" }, properties: ["parking.available"] },
    ]);
    await exchange.walk(PARKING);
    const upTo = async () => {
      const rows = await b.sql<{ until: Date }[]>`
        SELECT expires_at AS until FROM conditions.peer_readings(${clock.now}) ORDER BY ref`;
      return rows.map((r) => r.until.toISOString());
    };
    expect(await upTo()).toEqual(Array(2).fill("2026-10-01T10:30:00.000Z"));
    // Asked again an hour and a half later with no poll in between: nothing is extended.
    clock.advance(5400);
    await exchange.check();
    expect(await upTo()).toEqual([]);
    // One poll carries both, and no reading is written on either side.
    await poll(a, PARKING, clock.now, car(10, 20), { statesComplete: true });
    const { answer } = await exchange.check();
    expect(answer.results[0]?.status).toBe("unchanged");
    expect(await upTo()).toEqual(Array(2).fill("2026-10-01T12:00:00.000Z"));
    // Any accepted poll carries them all, as it does at the publisher: one of changes states one.
    clock.advance(1200);
    await poll(
      a,
      PARKING,
      clock.now,
      { observations: [spaces("p1", 11, clock.now)] },
      { complete: false },
    );
    await exchange.round();
    expect(await upTo()).toEqual(Array(2).fill("2026-10-01T12:20:00.000Z"));
  });
});
