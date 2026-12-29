import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFetchState, type FetchOptions, fetchEndpoint } from "../fetch.js";
import { catalogFeed } from "./helpers/catalog-feed.js";

/** A status as the server keeps it: when it received it, which it does not say, and the record. */
interface Status {
  received: string;
  id: string;
  last_updated?: string;
}

/**
 * A server that answers the statuses received since `date_from`, oldest
 * first, at most `limit` of them, and gives no sign that it left any out.
 * `before` changes what it holds ahead of a request.
 */
function statusServer(
  held: Status[],
  { limit = 3, before }: { limit?: number; before?: (request: number) => void } = {},
) {
  const calls: string[] = [];
  const fn = (async (input: string | URL | Request) => {
    before?.(calls.length);
    const url = new URL(String(input));
    calls.push(url.searchParams.get("date_from")!);
    const from = Date.parse(url.searchParams.get("date_from")!);
    const data = held
      .filter((s) => Date.parse(s.received) >= from)
      .sort((a, b) => Date.parse(a.received) - Date.parse(b.received))
      .slice(0, limit)
      .map(({ received: _received, ...record }) => record);
    return new Response(JSON.stringify({ data, status_code: 1000 }));
  }) as unknown as typeof fetch;
  return { fn, calls };
}

const feed = (pagination: object = {}, endpoint: object = {}) =>
  catalogFeed({
    endpoints: {
      main: {
        url: "https://ocpi.test/status?date_from=2020-01-01T00:00:00Z&limit=3",
        cadenceSec: 300,
        pagination: {
          mode: "since",
          param: "date_from",
          timePath: "last_updated",
          pageSize: 3,
          ...pagination,
        },
        ...endpoint,
      },
    },
  });

async function walk(fn: typeof fetch, source = feed(), opts: FetchOptions = {}) {
  const res = await fetchEndpoint(source, "main", fn, { state: createFetchState(), ...opts });
  if (res.status !== "fetched") throw new Error(res.status);
  return res.buffers.map(
    (b) => (JSON.parse(b.toString("utf8")) as { data: { id: string; status?: string }[] }).data,
  );
}

const at = (time: string) => `2026-12-29T${time}Z`;
/** Received a second after it happened, unless said otherwise. */
const status = (id: string, happened: string, received = happened): Status => ({
  id,
  last_updated: at(happened),
  received: at(received),
});

const SEVEN = [
  status("a", "08:00:00.400", "08:00:01"),
  status("b", "08:10:00.100", "08:10:01"),
  status("c", "08:20:00.900", "08:20:00.950"),
  status("d", "08:30:00.200", "08:30:01"),
  status("e", "08:40:00.300", "08:40:00.350"),
  status("f", "08:50:00.700", "08:50:01"),
  status("g", "09:00:00.500", "09:00:01"),
];

describe("fetchEndpoint pagination by time (mode since)", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(at("12:00:00")) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("asks on from the latest time of every full answer until one is not full", async () => {
    const { fn, calls } = statusServer(SEVEN);
    const pages = await walk(fn);
    expect(new Set(pages.flat().map((r) => r.id))).toEqual(new Set("abcdefg"));
    // A minute before the latest time, in whole seconds rounded down.
    // The third answer is full too, so a fourth shows that nothing is left.
    expect(calls).toEqual(["2020-01-01T00:00:00Z", at("08:19:00"), at("08:39:00"), at("08:59:00")]);
  });

  it("takes a full answer for one that may leave out the rest, however many records there are", async () => {
    const { fn, calls } = statusServer(SEVEN.slice(0, 3));
    expect((await walk(fn)).flat().map((r) => r.id)).toEqual(["a", "b", "c", "c"]);
    expect(calls).toHaveLength(2);
  });

  it("advances by the latest time, not the last record's", async () => {
    const { fn, calls } = statusServer([
      status("a", "08:00:00"),
      status("b", "08:20:00", "08:20:00.500"),
      // Received last, though it happened long before.
      status("late", "03:00:00", "08:20:30"),
      status("d", "08:30:00"),
    ]);
    const pages = await walk(fn);
    expect(new Set(pages.flat().map((r) => r.id))).toEqual(new Set(["a", "b", "late", "d"]));
    expect(calls[1]).toBe(at("08:19:00"));
  });

  it("keeps the answers in request order, so a repeated record's latest one comes last", async () => {
    const held = SEVEN.slice(0, 4).map((s) => ({ ...s, status: "AVAILABLE" }));
    const { fn } = statusServer(held, {
      before: (request) => {
        if (request === 1) {
          held[0] = { ...status("a", "11:59:00"), status: "CHARGING" };
        }
      },
    });
    const pages = await walk(fn);
    const states = pages.flat().flatMap((r) => (r.id === "a" ? [r.status] : []));
    expect(states).toEqual(["AVAILABLE", "CHARGING", "CHARGING"]);
  });

  it("starts at the instant a role of changes asks from, and walks on from there", async () => {
    const { fn, calls } = statusServer(SEVEN);
    const changes = feed({}, { changesSince: { param: "date_from" } });
    const pages = await walk(fn, changes, { since: Date.parse(at("08:20:00.700")) });
    expect(new Set(pages.flat().map((r) => r.id))).toEqual(new Set("cdefg"));
    expect(calls).toEqual([at("08:20:00"), at("08:39:00"), at("08:59:00")]);
  });

  it("answers no records without a failure: nothing has changed", async () => {
    const { fn, calls } = statusServer([]);
    expect(await walk(fn)).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("goes on when the last record changes between two requests: others come again too", async () => {
    const held = [
      status("a", "08:00:00"),
      status("b", "08:19:30"),
      status("c", "08:20:00"),
      status("d", "08:30:00"),
    ];
    const { fn, calls } = statusServer(held, {
      before: (request) => {
        if (request === 1) held[2] = status("c", "11:59:00");
      },
    });
    const pages = await walk(fn);
    expect(pages[1]!.map((r) => r.id)).toEqual(["b", "d", "c"]);
    expect(calls[1]).toBe(at("08:19:00"));
  });

  it("asks on from the latest time itself where a minute before it leads nowhere", async () => {
    const { fn, calls } = statusServer(
      ["10", "20", "30", "40", "50"].map((second) => status(second, `08:00:${second}`)),
    );
    const pages = await walk(
      fn,
      feed({}, { url: "https://ocpi.test/status?date_from=2026-12-29T08:00:00Z" }),
    );
    expect(new Set(pages.flat().map((r) => r.id))).toEqual(new Set(["10", "20", "30", "40", "50"]));
    expect(calls).toEqual([at("08:00:00"), at("08:00:30"), at("08:00:50")]);
  });

  it("fails when a full answer does not move the time on", async () => {
    const { fn, calls } = statusServer(
      ["a", "b", "c", "d"].map((id) => status(id, "08:00:00.100", "08:00:00.200")),
    );
    await expect(walk(fn)).rejects.toThrow(/does not advance past 2026-12-29T08:00:00Z/);
    expect(calls).toEqual(["2020-01-01T00:00:00Z", at("07:59:00"), at("08:00:00")]);
  });

  it.each([
    ["has none", undefined],
    ["is no time", "yesterday"],
    ["is a day off the calendar", "2026-02-30T08:00:00Z"],
  ])("fails when the time of a full answer's records %s", async (_, last_updated) => {
    const { fn, calls } = statusServer(
      SEVEN.map(({ last_updated: _own, ...s }) => ({
        ...s,
        ...(last_updated === undefined ? {} : { last_updated }),
      })),
    );
    await expect(walk(fn)).rejects.toThrow(/no record .* a time at last_updated/);
    expect(calls).toHaveLength(1);
  });

  it("refuses to start at a time still to come: an empty answer would look complete", async () => {
    const { fn, calls } = statusServer(SEVEN);
    const url = "https://ocpi.test/status?date_from=2026-12-29T12:00:01Z";
    await expect(walk(fn, feed({}, { url }))).rejects.toThrow(/starts at a time still to come/);
    expect(calls).toEqual([]);
  });

  it("does not advance by a time still to come, which would skip what came before it", async () => {
    const held = [...SEVEN];
    held[1] = status("b", "23:00:00", "08:10:01");
    const { fn, calls } = statusServer(held);
    expect(new Set((await walk(fn)).flat().map((r) => r.id))).toEqual(new Set("abcdefg"));
    expect(calls[1]).toBe(at("08:19:00"));
  });

  it("fails when a fast clock's time skipped records: no answer repeats one of the last", async () => {
    const held = [...SEVEN];
    // Dated ahead of its receipt, past c, d and e.
    held[1] = status("b", "08:45:00", "08:10:01");
    const { fn, calls } = statusServer(held);
    await expect(walk(fn)).rejects.toThrow(/repeats no record/);
    expect(calls).toHaveLength(2);
  });

  it("fails at maxPages while the answers are still full", async () => {
    const { fn, calls } = statusServer(SEVEN);
    await expect(walk(fn, feed({ maxPages: 2 }))).rejects.toThrow(/maxPages=2/);
    expect(calls).toHaveLength(2);
  });

  it("fails without a time to start from, and on an answer without its records", async () => {
    const { fn, calls } = statusServer(SEVEN);
    const url = "https://ocpi.test/status?limit=3";
    await expect(walk(fn, feed({}, { url }))).rejects.toThrow(/no time in date_from/);
    expect(calls).toEqual([]);
    const none = (async () => new Response('{"data":null}')) as unknown as typeof fetch;
    await expect(walk(none)).rejects.toThrow(/expected array at data/);
  });

  it("fails whole when a later answer does", async () => {
    const { fn } = statusServer(SEVEN);
    let request = 0;
    const failing = (async (...args: Parameters<typeof fetch>) =>
      ++request === 3 ? new Response(null, { status: 403 }) : fn(...args)) as typeof fetch;
    await expect(walk(failing)).rejects.toThrow(/403/);
  });
});
