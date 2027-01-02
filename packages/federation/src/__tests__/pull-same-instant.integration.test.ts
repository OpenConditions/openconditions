import {
  listFeatures,
  listLatestObservations,
  listSituations,
  readCoverage,
  readGrid,
} from "@openconditions/core";
import { publishSources, writeSnapshotIn } from "@openconditions/storage";
import { acceptSource } from "@openconditions/test-database";
import type postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { PAGE_BUDGET } from "../publish/index.js";
import {
  A,
  B,
  type Clock,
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
  site,
  spaces,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

/**
 * What the publisher's own readers show and what its subscriber shows, asked
 * of both at the same instants, whatever kind of polls led up to them.
 */

const START = "2026-10-01T10:00:00.000Z";

let a: Instance;
let b: Instance;
let clock: Clock;
let exchange: Exchange;

beforeAll(async () => {
  clock = clockAt(START);
  [a, b] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
}, 120_000);
afterAll(async () => {
  await a?.db.close();
  await b?.db.close();
});
beforeEach(async () => {
  clock.now = START;
  await clear(a);
  await clear(b);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
});

const reader = ({ sql }: Instance) => ({
  execute: async <T>(q: string, params: unknown[] = []) =>
    (await (sql as postgres.Sql).unsafe(q, params as never[])) as unknown as T,
});

const later = (sec: number) => new Date(Date.parse(clock.now) + sec * 1000).toISOString();

/** The states an instance's own API gives as holding at `at`, each with until when. */
async function states(instance: Instance, at: string): Promise<[string, unknown][]> {
  const { records } = await listLatestObservations(reader(instance) as never, registry, {
    scope: "public",
    at: new Date(at),
    limit: 1000,
  });
  return records
    .map((r): [string, unknown] => [r["id"] as string, r["validUntil"]])
    .sort(([x], [y]) => (x < y ? -1 : 1));
}

async function situations(instance: Instance, at: string): Promise<string[]> {
  const { records } = await listSituations(
    reader(instance) as never,
    {
      scope: "public",
      at: new Date(at),
      limit: 1000,
    } as never,
  );
  return records.map((r) => (r as Rec)["id"] as string).sort();
}

/** What the subscriber should show at `at`: the publisher's states, for an hour without contact. */
async function shownBy(at: string): Promise<[string, unknown][]> {
  const [grant] = await b.sql<{ silent: Date }[]>`
    SELECT shown_until AS silent FROM conditions.peer_grant`;
  const silent = grant!.silent.toISOString();
  return at >= silent
    ? []
    : (await states(a, at)).map(([id, until]) => [id, (until as string) < silent ? until : silent]);
}

/** Both show the same states now and at every later instant nothing more is heard. */
async function sameStates(count: number): Promise<void> {
  expect(await states(a, clock.now)).toHaveLength(count);
  for (const sec of [0, 600, 1799, 1801, 3599, 3600, 7199, 7201]) {
    const at = later(sec);
    expect(await states(b, at), `${sec} s later`).toEqual(await shownBy(at));
  }
}

const parking: Selection = {
  source: PARKING,
  coverage: { observation: "current" },
  properties: ["parking.available"],
};

/** A poll the ingest accepted though it could not take everything in it. */
async function accepted(
  drafts: Rec[],
  opts: { statesComplete?: boolean; cadenceSec?: number } = {},
): Promise<number> {
  return publishSources(a.sql, [PARKING], async (publication) => {
    const { rejected } = await writeSnapshotIn(
      publication,
      PARKING,
      { observations: drafts },
      {
        registry,
        instanceId: A,
        now: clock.now,
        complete: false,
        statesComplete: opts.statesComplete ?? true,
      },
    );
    await publication.tx`
      INSERT INTO conditions.source_status
        (source, last_success_at, last_publication_at, updated_at)
      VALUES (${PARKING}, ${clock.now}, ${clock.now}, ${clock.now})
      ON CONFLICT (source) DO UPDATE SET last_publication_at = excluded.last_publication_at`;
    await acceptSource(publication.tx, PARKING, clock.now, {
      cadenceSec: opts.cadenceSec ?? 120,
      windowSec: 600,
    });
    return rejected.length;
  }) as Promise<number>;
}

const parks = (n: number) => Array.from({ length: n }, (_, i) => spaces(`p${i}`, 5, START));
const broken = () => ({ ...spaces("broken", 1, START), result: { type: "count", value: -3.5 } });

describe("a state that does not change", () => {
  it.each([
    ["every poll states them all", () => accepted(parks(10)), 0],
    ["one reading of every poll is rejected", () => accepted([...parks(10), broken()]), 1],
    [
      "the polls are of a list of changes, and nothing changed",
      () => accepted([], { statesComplete: false }),
      0,
    ],
  ])("holds as long here as at its publisher while %s", async (_when, next, rejects) => {
    await accepted(parks(10));
    await exchange.ask([parking]);
    await exchange.round();
    for (let i = 0; i < 30; i += 1) {
      clock.advance(120);
      expect(await next()).toBe(rejects);
      await exchange.round();
    }
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
    await sameStates(10);
  });

  it("ends here as there when a whole list leaves it out", async () => {
    await accepted(parks(10));
    await exchange.ask([parking]);
    await exchange.round();
    clock.advance(120);
    await accepted(parks(8));
    await exchange.round();
    await sameStates(8);
  });

  it("is not held past the next poll by one dated by a clock that ran ahead", async () => {
    await accepted(parks(3));
    await exchange.ask([parking]);
    await exchange.round();
    clock.advance(120);
    const now = clock.now;
    clock.advance(10 * 3600);
    await accepted(parks(3));
    clock.now = now;
    await exchange.round();
    await sameStates(3);
    clock.advance(120);
    await accepted(parks(3));
    await exchange.round();
    // The source falls silent: nothing of the clock that ran ahead is left.
    expect(await states(b, later(1801))).toEqual([]);
    await sameStates(3);
  });

  it("follows a cadence that changed with the first poll made at it", async () => {
    await accepted(parks(3));
    await exchange.ask([parking]);
    await exchange.round();
    clock.advance(120);
    await accepted(parks(3), { cadenceSec: 3600 });
    await exchange.round();
    expect(await b.sql`SELECT readings_until FROM conditions.peer_grant`).toEqual([
      { readings_until: new Date(later(7200)) },
    ]);
    await sameStates(3);
    // And back: what an hourly poll carried for two hours, one every two minutes does not.
    clock.advance(3600);
    await accepted(parks(3), { cadenceSec: 120 });
    await exchange.round();
    expect(await states(b, later(1801))).toEqual([]);
    await sameStates(3);
  });
});

describe("the end a poll gives what it carries", () => {
  it.each(["page", "check"])(
    "keeps the shortest %s evidence through restart until the overlap covers the change",
    async (via) => {
      const budget = { ...PAGE_BUDGET, items: 1 };
      const next = async () => {
        const { held, request, answer } = await exchange.fetchPage(PARKING, budget);
        if (!answer.ok) throw new Error("refused");
        expect(await exchange.land(held, request, answer.value)).toMatchObject({
          status: "landed",
        });
        return answer.value;
      };
      await accepted(parks(3), { cadenceSec: 3600 });
      await exchange.ask([parking]);
      const first = await next();
      const changed = (value: number) => [spaces("p0", value, START), ...parks(3).slice(1)];
      clock.advance(120);
      await accepted(changed(7));
      const short =
        via === "page"
          ? (await next()).evidence
          : (await exchange.check()).answer.results[0]?.evidence;
      expect(short?.readingsUntil).toBe(later(1800));
      // The short limit passes. A later poll changes a reading behind the scan.
      clock.advance(1801);
      await accepted(changed(9), { cadenceSec: 3600 });
      exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
      const final = (await exchange.walk(PARKING, { budget })).pages.at(-1)!;
      expect(final.version).toBeGreaterThan(first.startVersion);
      if (via === "page") expect(final.evidence?.readingsUntil).toBe(short?.readingsUntil);
      expect(await states(b, clock.now)).toEqual([]);
      expect(await b.sql`SELECT readings_until FROM conditions.peer_grant`).toEqual([
        { readings_until: new Date(short!.readingsUntil) },
      ]);
      const held = await exchange.grant(PARKING);
      expect(held.base_version).toBe(first.startVersion);
      expect(held.walk).toMatchObject({
        page: 1,
        base: final.done!.base,
        overlapSince: Date.parse(START),
      });
      await exchange.walk(PARKING);
      expect(await states(b, clock.now)).toEqual(await shownBy(clock.now));
      expect(
        await b.sql`SELECT value_num FROM conditions.peer_reading ORDER BY value_num DESC LIMIT 1`,
      ).toEqual([{ value_num: 9 }]);
      expect((await exchange.check()).due).toEqual([]);
    },
  );

  it("counts from the first page that arrives, and not from a check before it", async () => {
    await accepted(parks(2));
    await exchange.ask([parking]);
    await exchange.walk(PARKING);
    clock.advance(120);
    await accepted([spaces("p0", 7, START), ...parks(2).slice(1)]);
    // The first page is lost, and a check is answered before it is asked for again.
    await exchange.fetchPage(PARKING);
    await exchange.check();
    clock.advance(60);
    await accepted([spaces("p0", 9, START), ...parks(2).slice(1)]);
    await exchange.walk(PARKING);
    const shown = await states(a, clock.now);
    expect(shown).toHaveLength(2);
    expect(await states(b, clock.now)).toEqual(shown);
  });

  it("is the earlier of the first page's and that of a check that overtook it", async () => {
    await accepted(parks(2), { cadenceSec: 3600 });
    await exchange.ask([parking]);
    const { held, request, answer } = await exchange.fetchPage(PARKING);
    if (!answer.ok) throw new Error("refused");
    await accepted(parks(2));
    const { answer: told } = await exchange.check();
    const until = told.results[0]?.evidence?.readingsUntil;
    expect(Date.parse(until!)).toBeLessThan(Date.parse(answer.value.evidence!.readingsUntil));
    expect(await exchange.land(held, request, answer.value)).toMatchObject({ done: true });
    expect(await b.sql`SELECT readings_until FROM conditions.peer_grant`).toEqual([
      { readings_until: new Date(until!) },
    ]);
  });

  it("is taken at once when it comes earlier, a page into a walk that began before", async () => {
    await accepted(parks(2), { cadenceSec: 3600 });
    await exchange.ask([parking]);
    await exchange.round();
    await accepted([spaces("p0", 1, START), spaces("p1", 2, START)], { cadenceSec: 3600 });
    const pages: number[] = [];
    await exchange.check();
    await exchange.walk(PARKING, {
      budget: { ...PAGE_BUDGET, items: 1 },
      between: async () => {
        pages.push(pages.length);
        // The walk goes on while its source is polled more often, and then no more.
        clock.advance(120);
        if (pages.length === 1) {
          await accepted([spaces("p0", 1, START), spaces("p1", 2, START)], { cadenceSec: 120 });
        }
      },
    });
    expect(pages.length).toBeGreaterThan(0);
    await sameStates(2);
  });

  it.each(["yes", "no", undefined])(
    "applies expiry and derived redistribution (%s) to peer grids",
    async (permission) => {
      const readings = parks(3);
      if (permission !== undefined) {
        for (const reading of readings) {
          const { attribution } = reading["provenance"] as { attribution: Rec };
          attribution["rights"] = {
            source_redistribution: "yes",
            derived_redistribution: permission,
            commercial_use: "yes",
            attribution_required: "no",
            retention: "yes",
            evidence_origin: "test",
            evidence_version: "1",
            reviewed_at: "2026-09-11T00:00:00Z",
          };
        }
      }
      expect(await accepted(readings)).toBe(0);
      await exchange.ask([parking]);
      await exchange.round();
      const counted = async (instance: Instance, at: string) => {
        const db = reader(instance) as never;
        const grid = await readGrid(db, {
          scope: "public",
          property: "parking.available",
          bbox: [8, 48, 9, 50],
          cellDeg: 1,
          since: new Date(START),
          at: new Date(at),
        });
        const coverage = await readCoverage(db, { scope: "public", at: new Date(at) });
        return {
          listed: (await states(instance, at)).length,
          grid: grid.cells.reduce((sum, [, , count]) => sum + count, 0),
          covered: coverage.reduce((sum, { records }) => sum + records, 0),
        };
      };
      for (const [sec, n] of [
        [1799, 3],
        [1801, 0],
      ] as const) {
        const all = { listed: n, grid: n, covered: n };
        expect(await counted(a, later(sec)), `there, ${sec} s later`).toEqual(all);
        expect(await counted(b, later(sec)), `here, ${sec} s later`).toEqual({
          ...all,
          grid: permission === "yes" ? n : 0,
        });
      }
    },
  );

  it("is of the parts that answered: a poll of the live states alone carries no catalogue", async () => {
    const flow: Selection = {
      source: FLOW,
      coverage: { feature: "current", observation: "current" },
      properties: ["traffic.speed"],
    };
    await poll(a, FLOW, clock.now, {
      features: [site("s1", clock.now)],
      observations: [speed("s1", 80, clock.now)],
    });
    await exchange.ask([flow]);
    await exchange.round();
    const whole = clock.now;
    clock.advance(3000);
    await poll(
      a,
      FLOW,
      clock.now,
      { observations: [speed("s1", 81, clock.now)] },
      { complete: false },
    );
    // The status poll ran under a longer base interval. Neither instance
    // may use it for the old catalogue, whose original cap is one hour.
    await a.sql`UPDATE conditions.source_endpoint SET accepted_at = ${whole},
      records_until = records_until - (accepted_at - ${whole}::timestamptz)
      WHERE source_id = ${FLOW} AND role = 'register'`;
    await exchange.round();
    const sites = async (instance: Instance, at: string) =>
      (
        await listFeatures(
          reader(instance) as never,
          {
            scope: "public",
            at: new Date(at),
            limit: 10,
          } as never,
        )
      ).records.length;
    for (const [sec, features, readings] of [
      [599, 1, 1],
      [601, 0, 1],
      [1801, 0, 0],
    ] as const) {
      for (const instance of [a, b]) {
        expect(await sites(instance, later(sec)), `${instance.id} ${sec}`).toBe(features);
        expect(await states(instance, later(sec)), `${instance.id} ${sec}`).toHaveLength(readings);
      }
    }
  });
});

it("shows the same situations at every instant up to the publisher's next word", async () => {
  const at = clock.now;
  await publishSources(a.sql, [EVENTS], async (publication) => {
    await writeSnapshotIn(
      publication,
      EVENTS,
      {
        situations: [
          closure("lasting", at),
          closure("short", at, { expiresAt: later(600) }),
          closure("long", at, { expiresAt: later(5400) }),
        ],
      },
      { registry, instanceId: A, now: at, complete: true },
    );
    await publication.tx`
      INSERT INTO conditions.source_status (source, last_success_at, last_publication_at, updated_at)
      VALUES (${EVENTS}, ${at}, ${at}, ${at})`;
    await acceptSource(publication.tx, EVENTS, at, { cadenceSec: 120, windowSec: 600 });
  });
  await exchange.ask([{ source: EVENTS, coverage: { situation: "current" } }]);
  await exchange.round();
  for (const [sec, count] of [
    [0, 3],
    [599, 3],
    [601, 2],
    [3599, 2],
    // The source fell silent: what states no end of its own is carried no longer, here or there.
    [3601, 0],
    [5399, 0],
    [7201, 0],
  ] as const) {
    const shownThere = await situations(a, later(sec));
    expect(shownThere, `${sec} s later`).toHaveLength(count);
    expect(await situations(b, later(sec)), `${sec} s later`).toEqual(shownThere);
  }
});
