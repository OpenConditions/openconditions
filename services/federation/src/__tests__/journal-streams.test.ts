import {
  createInMemoryRateLimiter,
  encodeOutboxCursor,
  type OutboxPage,
  ratePolicyForTier,
} from "@openconditions/federation";
import type postgres from "postgres";
import { expect, it, vi } from "vitest";
import { JournalStreams, STREAMS_AT_ONCE, STREAMS_PER_PEER } from "../journal-streams.js";
import { PageLane } from "../page-lane.js";

const START = Date.parse("2026-07-01T00:00:00.000Z");
const PAGE = {} as OutboxPage;
const BEHIND = encodeOutboxCursor({ txid: "9", seq: 99 });
const LAST = { txid: "10", seq: 100 };

/** Streams over a journal whose last entry is `LAST`, at a clock of the test's own. */
function open() {
  const clock = { now: START };
  const look = vi.fn(async () => [{ txid: LAST.txid, seq: String(LAST.seq) }]);
  const rateLimiter = createInMemoryRateLimiter();
  const lane = new PageLane(2);
  const streams = new JournalStreams({
    sql: look as unknown as postgres.Sql,
    lane,
    rateLimiter,
    now: () => new Date(clock.now).toISOString(),
  });
  const read = (peerId: string, after = BEHIND, page = async () => PAGE) =>
    streams.read({ peerId, tier: 0, after }, page);
  return { clock, look, rateLimiter, lane, streams, read };
}

it("gives a peer only so many streams, and all of them together too", () => {
  const { streams } = open();
  const mine = Array.from({ length: STREAMS_PER_PEER }, () => streams.enter("a"));
  expect(mine.every((leave) => leave !== undefined)).toBe(true);
  expect(streams.enter("a")).toBeUndefined();
  // One that closes makes room for one, however often it says so.
  mine[0]?.();
  mine[0]?.();
  expect(streams.enter("a")).toBeDefined();
  expect(streams.enter("a")).toBeUndefined();

  let others = 0;
  for (let peer = 0; streams.enter(`peer${Math.floor(peer / STREAMS_PER_PEER)}`); peer += 1) {
    others += 1;
  }
  expect(others).toBe(STREAMS_AT_ONCE - STREAMS_PER_PEER);
  expect(streams.enter("late")).toBeUndefined();
});

it("counts a stream's pages with the pages the peer asks for itself", async () => {
  const { clock, rateLimiter, read } = open();
  const budget = ratePolicyForTier(0).read;
  expect(rateLimiter.check("a", "read", 0, budget - 1, clock.now).ok).toBe(true);
  expect(await read("a")).toBe(PAGE);
  expect(await read("a")).toBeUndefined();
  // However many of its streams ask in the window, the peer is refused once: none of them counts as not waiting.
  for (let i = 0; i < 20; i += 1) expect(await read("a")).toBeUndefined();
  expect(await read("b")).toBe(PAGE);
  clock.now += 60_000;
  expect(await read("a")).toBe(PAGE);
  expect(rateLimiter.policyOf("a", 0, clock.now)).toEqual(ratePolicyForTier(0));
});

it("makes a stream's page in the peer's turn, one at a time with its others", async () => {
  const { lane, read } = open();
  let finish = () => {};
  const page = lane.run("a", () => new Promise<void>((resolve) => (finish = resolve)));
  let made = false;
  const streamed = read("a", BEHIND, async () => {
    made = true;
    return PAGE;
  });
  await new Promise((resolve) => setImmediate(resolve));
  expect(made).toBe(false);
  finish();
  await page;
  expect(await streamed).toBe(PAGE);
});

it("answers every idle stream from one look at the journal, for no page of any", async () => {
  const { look, rateLimiter, clock, read } = open();
  const after = encodeOutboxCursor(LAST);
  const page = vi.fn(async () => PAGE);
  for (let i = 0; i < 50; i += 1) expect(await read(`peer${i % 5}`, after, page)).toBeUndefined();
  expect(page).not.toHaveBeenCalled();
  expect(look).toHaveBeenCalledTimes(1);
  expect(rateLimiter.check("peer0", "read", 0, ratePolicyForTier(0).read, clock.now).ok).toBe(true);
});

it("reads a withdrawal on a quiet stream until its cursor is acknowledged", async () => {
  const { streams } = open();
  const reader = { peerId: "a", tier: 1 as const, after: encodeOutboxCursor(LAST), resetXid: "11" };
  const page = async () => PAGE;
  expect(await streams.read(reader, page)).toBe(PAGE);
  expect(await streams.read({ ...reader, after: "11.0" }, page)).toBeUndefined();
});
