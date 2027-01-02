/**
 * What is ordered by a source's versions stays in order where a version gains
 * a digit, over one page and from one page to the next.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  A,
  B,
  clear,
  clockAt,
  closure,
  EVENTS,
  Exchange,
  FIRST_VERSION,
  type Instance,
  poll,
  publishCatalogue,
  publisherOf,
  receiverOf,
  startInstance,
} from "./pull-fixtures.integration.js";

const START = "2026-10-01T10:00:00.000Z";
const clock = clockAt(START);
let publisher: Instance;
let receiver: Instance;
let exchange: Exchange;

beforeAll(async () => {
  [publisher, receiver] = await Promise.all([startInstance(A, clock), startInstance(B, clock)]);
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

describe("events over versions that gain a digit", () => {
  it("come in the order of the versions, and none is left out", async () => {
    for (let i = 0; i < 12; i += 1) {
      await poll(publisher, EVENTS, clock.advance(60), {
        situations: [closure("X", clock.now, { headline: [{ lang: "en", text: `state ${i}` }] })],
      });
    }
    await exchange.ask([{ source: EVENTS, coverage: { situation: "events" } }]);
    await exchange.walk(EVENTS);
    const pages = await exchange.events(EVENTS);
    expect(pages.flatMap((page) => page.events.map((event) => event.at.version))).toEqual(
      Array.from({ length: 12 }, (_, i) => FIRST_VERSION + i),
    );
  });
});
