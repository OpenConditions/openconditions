import { setPermissions } from "@openconditions/test-database";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CurrentPage, Selection } from "../contract/index.js";
import {
  A,
  B,
  clear,
  clockAt,
  Exchange,
  FLOW,
  type Instance,
  PARKING,
  poll,
  publishCatalogue,
  publisherOf,
  type Rec,
  receiverOf,
  shown,
  spaces,
  speed,
  startInstance,
} from "./pull-fixtures.integration.js";

/** Readings in no grant though their rows stand: past the end they state, or withheld. */

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let a: Instance;
let b: Instance;
let exchange: Exchange;

beforeAll(async () => {
  [a, b] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
}, 120_000);
afterAll(async () => {
  await Promise.all([a?.db.close(), b?.db.close()]);
});
beforeEach(async () => {
  clock.now = START;
  await Promise.all([clear(a), clear(b)]);
  await publishCatalogue(a);
  exchange = new Exchange(publisherOf(a, clock), receiverOf(b, clock));
});

const parking: Selection = {
  source: PARKING,
  coverage: { observation: "current" },
  properties: ["parking.available"],
};
const speeds: Selection = {
  source: FLOW,
  coverage: { observation: "current" },
  properties: ["traffic.speed"],
};

/** How many readings the pages of a walk say each thing of. */
const said = ({ pages }: { pages: CurrentPage[] }) => {
  const intervals = pages.flatMap((page) => page.intervals);
  return {
    items: intervals.flatMap((i) => i.items).length,
    ends: intervals.flatMap((i) => i.ends ?? []).length,
    renewals: intervals.flatMap((i) => i.renewals ?? []).flatMap((group) => group.at).length,
  };
};

const held = async (source: string) => ({
  shown: (await shown(b, "observation", clock.now)).size,
  missing: Object.values((await exchange.grant(source)).missing).flat().length,
});

const later = (sec: number) => new Date(Date.parse(START) + sec * 1000).toISOString();

describe("a state that a complete list ended", () => {
  const states = (...locals: string[]) =>
    poll(
      a,
      PARKING,
      clock.now,
      { observations: locals.map((local) => spaces(local, 5, clock.now)) },
      { statesComplete: true },
    );

  it("ends for its holder by position, is never told to others, and comes back when it is stated again", async () => {
    await states("p1", "p2", "p3");
    await exchange.ask([parking]);
    await exchange.round();
    expect(await held(PARKING)).toEqual({ shown: 3, missing: 0 });

    clock.advance(120);
    await states("p2", "p3");
    clock.advance(10);
    expect(said(await exchange.walk(PARKING))).toEqual({ items: 0, ends: 1, renewals: 0 });
    expect(await held(PARKING)).toEqual({ shown: 2, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);

    // The same source asked for otherwise is read for the first time.
    await exchange.ask([parking, { ...parking, area: [5, 47, 15, 55] }]);
    const [first] = (await exchange.grants()).filter((g) => g.base === null);
    const again = new Exchange(exchange.publisher, exchange.receiver);
    again.grant = async () => (await exchange.grants()).find((g) => g.ref === first!.ref)!;
    expect(said(await again.walk(PARKING))).toEqual({ items: 2, ends: 0, renewals: 0 });

    clock.advance(120);
    await states("p1", "p2", "p3");
    expect(said(await exchange.walk(PARKING))).toEqual({ items: 1, ends: 0, renewals: 0 });
    expect(await held(PARKING)).toMatchObject({ shown: 3, missing: 0 });
  });
});

describe("a reading past the end it states", () => {
  /** One reading until `validSec`, whose source vouches for it until `expiresSec`. */
  const stated = (validSec: number, expiresSec: number, value = 50) =>
    poll(
      a,
      FLOW,
      clock.now,
      {
        observations: [
          {
            ...speed("s1", value, START),
            validUntil: later(validSec),
            freshness: { fetchedAt: START, expiresAt: later(expiresSec) },
          },
        ],
      },
      { complete: false },
    );
  const ask = async () => {
    await exchange.ask([speeds]);
    await exchange.round();
  };

  it("leaves its holder by itself, and a later renewal of its row ends it", async () => {
    await stated(300, 600);
    await ask();
    expect(await held(FLOW)).toEqual({ shown: 1, missing: 0 });
    clock.advance(301);
    expect((await exchange.check()).answer.results[0]?.status).toBe("unchanged");
    expect(await held(FLOW)).toEqual({ shown: 0, missing: 0 });

    await stated(300, 1200);
    expect(said(await exchange.walk(FLOW))).toEqual({ items: 0, ends: 1, renewals: 0 });
    expect(await held(FLOW)).toEqual({ shown: 0, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });

  it("is not missed by one who never had it, whatever its source renews", async () => {
    await stated(300, 600);
    clock.advance(301);
    await ask();
    await stated(300, 1200);
    await exchange.round();
    expect(await held(FLOW)).toEqual({ shown: 0, missing: 0 });
    expect(await b.sql`SELECT 1 FROM conditions.peer_reading`).toHaveLength(0);
    expect((await exchange.check()).due).toEqual([]);

    await stated(1800, 1200, 60);
    expect(said(await exchange.walk(FLOW))).toEqual({ items: 1, ends: 0, renewals: 0 });
    expect(await held(FLOW)).toEqual({ shown: 1, missing: 0 });
  });

  it("is gone when it is asked for by name, and its position is settled", async () => {
    await stated(1000, 60);
    clock.advance(70);
    await ask();
    await stated(1000, 1200);
    expect(said(await exchange.walk(FLOW))).toEqual({ items: 0, ends: 0, renewals: 1 });
    expect(await held(FLOW)).toEqual({ shown: 0, missing: 1 });
    clock.advance(1000);
    const { pages } = await exchange.walk(FLOW);
    expect(pages[0]).toMatchObject({ bodies: [], gone: [{ class: "observation" }] });
    expect(await held(FLOW)).toEqual({ shown: 0, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });
});

describe("a reading worked out of a source that keeps such to itself", () => {
  const withheld = (expiresSec: number): Rec => {
    const draft = speed("made", 50, START);
    return {
      ...draft,
      provenance: { ...(draft["provenance"] as Rec), origin: "derived" },
      freshness: { fetchedAt: START, expiresAt: later(expiresSec) },
    };
  };
  const readings = (expiresSec: number) =>
    poll(a, FLOW, clock.now, {
      observations: [speed("measured", 60, START), withheld(expiresSec)],
    });

  it.each([
    ["no", 1, 0],
    ["yes", 2, 1],
  ] as const)("is renewed for nobody: derive %s", async (derive, items, renewals) => {
    await setPermissions(a.sql, FLOW, { derive });
    await readings(600);
    await exchange.ask([speeds]);
    expect(said(await exchange.walk(FLOW))).toEqual({ items, ends: 0, renewals: 0 });
    clock.advance(120);
    await readings(1200);
    expect(said(await exchange.walk(FLOW))).toEqual({ items: 0, ends: 0, renewals });
    expect(await held(FLOW)).toEqual({ shown: items, missing: 0 });
    expect((await exchange.check()).due).toEqual([]);
  });
});
