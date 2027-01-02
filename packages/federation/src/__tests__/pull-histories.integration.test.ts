import { publishSources, tombstoneRecords } from "@openconditions/storage";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { Selection } from "../contract/index.js";
import { PAGE_BUDGET } from "../publish/index.js";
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
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

/**
 * Random histories from a seed. After every walk the subscriber must hold what
 * an independent query of the publisher's tables selects, and what another
 * subscriber gets that reads everything afresh.
 */
type Rec = Record<string, unknown>;
type Box = [number, number, number, number];

const START = "2026-10-01T10:00:00.000Z";
const C = "c.example.org";
const STEPS = 14;
const LOCALS = Array.from({ length: 12 }, (_, i) => `r${i}`);
const AREAS: Box[] = [
  [4.7, 52.2, 5.1, 52.5],
  [4.0, 51.0, 5.0, 52.4],
];

/** A small generator of the same numbers for the same seed (mulberry32). */
function numbers(seed: number) {
  let state = seed;
  const next = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    chance: (p: number) => next() < p,
    below: (n: number) => Math.floor(next() * n),
  };
}

const clock = clockAt(START);
let a: Instance;
let b: Instance;
let c: Instance;

beforeAll(async () => {
  a = await startInstance(A, clock);
  b = await startInstance(B, clock);
  c = await startInstance(C, clock);
}, 120_000);

afterAll(async () => {
  for (const instance of [a, b, c]) await instance?.db.close();
});

beforeEach(async () => {
  clock.now = START;
  await Promise.all([a, b, c].map(clear));
  await publishCatalogue(a);
});

const PLACES: [number, number][] = [
  [4.9, 52.37],
  [4.5, 51.9],
  [5.9, 53.1],
  [5.1, 52.5],
];

it.each([1, 2, 3, 111, 121, 139])(
  "history %i leaves both subscribers with what holds",
  async (seed) => {
    const random = numbers(seed);
    const area = AREAS[seed % AREAS.length]!;
    const publisher = publisherOf(a, clock, { [B]: {}, [C]: {} });
    const selections: Selection[] = [
      { source: EVENTS, coverage: { situation: "events" }, area },
      {
        source: FLOW,
        coverage: { observation: "current" },
        properties: ["traffic.speed"],
        area,
      },
    ];
    const steady = new Exchange(publisher, receiverOf(b, clock));
    /** The state of each record as its feed last gave it. */
    const roads = new Map<string, Rec>();
    const erased = new Set<string>();
    let compared = 0;
    // A source is granted once something of it was published.
    await poll(a, EVENTS, clock.now, { situations: [closure("first", clock.now)] });
    await poll(a, FLOW, clock.now, { observations: [speed("first", 50, clock.now)] });
    expect((await steady.ask(selections)).map((o) => o.status)).toEqual(["taken", "taken"]);

    for (let step = 0; step < STEPS; step += 1) {
      clock.advance(20 + random.below(120));
      if (random.chance(0.8)) {
        for (const local of LOCALS) {
          const [lon, lat] = PLACES[random.below(PLACES.length)]!;
          if (random.chance(0.25)) {
            const ends = random.chance(0.3)
              ? { expiresAt: new Date(Date.parse(clock.now) + 90_000).toISOString() }
              : {};
            roads.set(
              local,
              closure(local, clock.now, {
                lon,
                lat,
                ...ends,
                headline: [{ lang: "en", text: `${local} at ${step}` }],
              }),
            );
          } else if (random.chance(0.15)) roads.delete(local);
        }
        const drafts = [...roads].filter(([local]) => !erased.has(local)).map(([, draft]) => draft);
        await poll(a, EVENTS, clock.now, { situations: drafts });
      }
      if (random.chance(0.6)) {
        const observations = LOCALS.filter(() => random.chance(0.5)).map((local, i) => {
          const [lon, lat] = PLACES[i % PLACES.length]!;
          // Now and then a reading dated a little ahead of the clock.
          const at = random.chance(0.1)
            ? new Date(Date.parse(clock.now) + 100_000).toISOString()
            : clock.now;
          return speed(local, 20 + random.below(100), at, { lon, lat });
        });
        await poll(a, FLOW, clock.now, { observations });
      }
      if (random.chance(0.15)) {
        const local = LOCALS[random.below(LOCALS.length)]!;
        if (roads.has(local)) {
          erased.add(local);
          await publishSources(a.sql, [EVENTS], (publication) =>
            tombstoneRecords(
              publication,
              EVENTS,
              "situation",
              [`oc:situation:${EVENTS}:${local}`],
              "rights_revoked",
              { registry, now: clock.now },
            ),
          );
        }
      }
      // A subscriber away for a while, one that loses an answer, and one that reads by the crumb.
      if (random.chance(0.3)) continue;
      const { due } = await steady.check();
      if (due.some((d) => d.controls)) await steady.controls();
      for (const grant of await steady.grants()) {
        if (!due.some((d) => d.ref === grant.ref && d.walk)) continue;
        if (random.chance(0.3)) await steady.fetchPage(grant.source_id);
        const budget = random.chance(0.5)
          ? { ...PAGE_BUDGET, items: 1 + random.below(4), rows: 4 + random.below(12) }
          : undefined;
        await steady.walk(grant.source_id, { ...(budget === undefined ? {} : { budget }) });
      }

      const afresh = new Exchange(publisher, receiverOf(c, clock));
      await clear(c);
      await afresh.ask(selections);
      for (const [cls, source, opts] of [
        ["situation", EVENTS, { area }],
        ["observation", FLOW, { area, properties: ["traffic.speed"] }],
      ] as ["situation" | "observation", string, { area: Box; properties?: string[] }][]) {
        await afresh.walk(source);
        const want = await expected(a, cls, source, clock.now, opts);
        expect(await shown(c, cls, clock.now), `whole read at step ${step}`).toEqual(want);
        expect(await shown(b, cls, clock.now), `kept up at step ${step}`).toEqual(want);
        compared += want.size;
      }
    }
    expect(compared).toBeGreaterThan(20);
  },
  60_000,
);
