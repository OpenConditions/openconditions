import { afterEach, describe, expect, it, vi } from "vitest";
import { Places } from "../importers/places.js";
import { WorkTurn } from "../importers/work-turn.js";

const flush = () => new Promise((resolve) => setImmediate(resolve));

/** Asks for a place under a name, noting in `log` when it is given. */
function asking(places: Places, log: string[]) {
  return (name: string, interactive = false, signal?: AbortSignal) =>
    places.take({ interactive, signal }).then((release) => {
      log.push(name);
      return release;
    });
}

describe("places", () => {
  it("are given in the order asked, to whoever waits for an answer first", async () => {
    const log: string[] = [];
    const ask = asking(new Places(1), log);
    const first = await ask("poll 1");
    const rest = [ask("poll 2"), ask("poll 3"), ask("read", true)];
    await flush();
    expect(log).toEqual(["poll 1"]);
    first();
    for (const next of [rest[2]!, rest[0]!, rest[1]!]) (await next)();
    expect(log).toEqual(["poll 1", "read", "poll 2", "poll 3"]);
  });

  it("leave the reserved ones free of work nobody waits for", async () => {
    const log: string[] = [];
    const ask = asking(new Places(3, 1), log);
    const polls = [await ask("poll 1"), await ask("poll 2")];
    const third = ask("poll 3");
    const read = await ask("read 1", true);
    const late = ask("read 2", true);
    await flush();
    expect(log).toEqual(["poll 1", "poll 2", "read 1"]);
    // The read's place does not go to a poll, but to the next read.
    read();
    (await late)();
    await flush();
    expect(log).toEqual(["poll 1", "poll 2", "read 1", "read 2"]);
    polls[0]!();
    (await third)();
    polls[1]!();
    // A poll gets through while reads hold no more than they were left.
    const reads = [await ask("read 3", true), await ask("read 4", true)];
    (await ask("poll 4"))();
    for (const release of reads) release();
  });

  it("are given back once, and let go of who no longer waits", async () => {
    const log: string[] = [];
    const places = new Places(1);
    const ask = asking(places, log);
    const first = await ask("a");
    const stop = new AbortController();
    const gone = ask("b", false, stop.signal);
    const third = ask("c");
    stop.abort(new Error("the poll was cancelled"));
    await expect(gone).rejects.toThrow("the poll was cancelled");
    first();
    first();
    const release = await third;
    const fourth = ask("d");
    await flush();
    expect(log).toEqual(["a", "c"]);
    places.close(new Error("closed"));
    await expect(fourth).rejects.toThrow("closed");
    await expect(ask("e")).rejects.toThrow("closed");
    release();
  });
});

describe("a turn", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps the place of large work from its first decode until it ends", async () => {
    const large = new Places(1);
    const log: string[] = [];
    const turn = (name: string) => new WorkTurn(name, () => log.push(name));
    const [register, next, small] = [turn("register"), turn("next"), turn("small")];
    await register.begin(large, {});
    await register.begin(large, {});
    const waiting = next.begin(large, {});
    await small.begin(undefined, {});
    await flush();
    expect(log).toEqual(["register", "register", "small"]);
    register.end();
    await waiting;
    expect(log.at(-1)).toBe("next");
    next.end();
    next.end();
    await large.take();
  });

  it("says how long it waited, by the work it is of", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const large = new Places(1);
      const release = await large.take();
      const waiting = new WorkTurn("nl-ndw-charging").begin(large, {});
      vi.setSystemTime(42_000);
      release();
      await waiting;
      const said = [...info.mock.calls, ...log.mock.calls].flat().join("\n");
      expect(said).toContain("nl-ndw-charging waited 42s");
    } finally {
      info.mockRestore();
      log.mockRestore();
    }
  });
});
