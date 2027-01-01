import { afterEach, describe, expect, it, vi } from "vitest";
import { Places } from "../importers/places.js";
import { Turns, WorkTurn } from "../importers/work-turn.js";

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

describe("places under readers without end", () => {
  /** Serves `n` readers one after another, others waiting before each of them leaves. */
  async function readers(places: Places, n: number) {
    const next = () => places.take({ interactive: true });
    const waiting = Array.from({ length: 3 }, next);
    for (let i = 0; i < n; i++) {
      waiting.push(next());
      (await waiting.shift()!)();
    }
    return waiting;
  }

  it.each([
    ["one place", 1, 0],
    ["a small lane", 3, 1],
    ["a small lane of two", 2, 1],
  ])("give the work behind them its turn in %s, again and again", async (_what, size, reserved) => {
    const places = new Places(size, reserved);
    let served = 0;
    const hold = Array.from({ length: size }, () => places.take({ interactive: true }));
    for (let i = 0; i < 50; i++) {
      void places.take({ group: `g${i % 3}` }).then((release) => {
        served += 1;
        release();
      });
    }
    const rest = readers(places, 1_000);
    for (const taken of hold) (await taken)();
    const left = await rest;
    // All of it was served while readers still waited.
    expect(served).toBe(50);
    for (const release of left) (await release)();
  });

  it("still keep the reserved place for the next reader when their turn comes", async () => {
    const places = new Places(2, 1);
    const polls = [places.take({ group: "a" }), places.take({ group: "b" })];
    const first = await polls[0]!;
    for (let i = 0; i < 20; i++) (await places.take({ interactive: true }))();
    let second = false;
    void polls[1]!.then(() => {
      second = true;
    });
    await flush();
    expect(second).toBe(false);
    first();
    await polls[1];
    await flush();
    expect(second).toBe(true);
  });
});

describe("places that many want at once", () => {
  it("give each registry one turn before anybody's next, however many feeds of it are due", async () => {
    const places = new Places(1);
    const order: string[] = [];
    const poll = async (id: string, group: string) => {
      const release = await places.take({ group });
      await flush();
      order.push(id);
      release();
    };
    await Promise.all([
      ...Array.from({ length: 50 }, (_, i) => poll(`wzdx-${i}`, "us-wzdx-registry")),
      poll("closures", "closures"),
      poll("hazards", "hazards"),
    ]);
    expect(order.slice(0, 4)).toEqual(["wzdx-0", "closures", "hazards", "wzdx-1"]);
    expect(order).toHaveLength(52);
  });

  it("charge a read to nobody's turn", async () => {
    const places = new Places(1);
    const order: string[] = [];
    const ask = (id: string, group: string, interactive = false) =>
      places.take({ group, interactive }).then((release) => {
        order.push(id);
        release();
      });
    const held = await places.take({ group: "a" });
    const all = [ask("a poll", "a"), ask("b poll", "b"), ask("b read", "b", true)];
    held();
    await Promise.all(all);
    expect(order).toEqual(["b read", "b poll", "a poll"]);
  });
});

describe("a turn", () => {
  afterEach(() => vi.useRealTimers());

  const LARGE = { bytes: 1e9, large: true };
  const SMALL = { bytes: 1, large: false };

  it("keeps its place from its first decode until the work ends", async () => {
    const turns = new Turns();
    const log: string[] = [];
    const turn = (name: string) => new WorkTurn(name, { onBegin: () => void log.push(name) });
    const [register, next, small] = [turn("register"), turn("next"), turn("small")];
    await register.begin(turns, LARGE, {});
    await register.begin(turns, SMALL, {});
    const waiting = next.begin(turns, LARGE, {});
    // A national register holds no closure up.
    await small.begin(turns, SMALL, {});
    await flush();
    expect(log).toEqual(["register", "register", "small"]);
    register.end();
    await waiting;
    expect(log.at(-1)).toBe("next");
    next.end();
    next.end();
    await turn("last").begin(turns, LARGE, {});
  });

  it("bounds the smaller ones until they are written, and always has one for a read", async () => {
    const turns = new Turns();
    const log: string[] = [];
    const begin = (name: string, interactive = false) => {
      const turn = new WorkTurn(name, { onBegin: () => void log.push(name) });
      return { turn, begun: turn.begin(turns, SMALL, { interactive }) };
    };
    const polls = ["a", "b", "c", "d", "e"].map((name) => begin(name));
    const read = begin("read", true);
    await flush();
    expect(log).toEqual(["a", "b", "c", "d", "read"]);
    read.turn.end();
    await flush();
    expect(log).not.toContain("e");
    polls[2]!.turn.end();
    await polls[4]!.begun;
    expect(log.at(-1)).toBe("e");
  });

  it("gives its small place back before it waits for the large one", async () => {
    const turns = new Turns();
    const register = new WorkTurn("register");
    await register.begin(turns, LARGE, {});
    const grown = Array.from({ length: 4 }, (_, i) => new WorkTurn(`grown-${i}`));
    for (const turn of grown) await turn.begin(turns, SMALL, {});
    const waiting = grown.map((turn) => turn.begin(turns, LARGE, {}).then(() => turn.end()));
    await new WorkTurn("closure").begin(turns, SMALL, {});
    register.end();
    await Promise.all(waiting);
  });

  it("asks for room once its turn has come, and begins nothing without", async () => {
    const turns = new Turns();
    const asked: unknown[] = [];
    const onBegin = vi.fn();
    const room = async (decode: unknown) => {
      asked.push(decode);
      throw new Error("held: the database is full on room");
    };
    const first = new WorkTurn("first");
    await first.begin(turns, LARGE, {});
    const turn = new WorkTurn("second", { room, onBegin });
    const begun = turn.begin(turns, LARGE, {});
    await flush();
    expect(asked).toEqual([]);
    first.end();
    await expect(begun).rejects.toThrow("full on room");
    expect(asked).toEqual([LARGE]);
    expect(onBegin).not.toHaveBeenCalled();
    turn.end();
  });

  it("says how long it waited, by the work it is of", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const turns = new Turns();
      const first = new WorkTurn("fr-irve-charging");
      await first.begin(turns, LARGE, {});
      const waiting = new WorkTurn("nl-ndw-charging").begin(turns, LARGE, {});
      vi.setSystemTime(42_000);
      first.end();
      await waiting;
      const said = [...info.mock.calls, ...log.mock.calls].flat().join("\n");
      expect(said).toContain("nl-ndw-charging waited 42s");
      expect(said).not.toContain("fr-irve-charging");
    } finally {
      info.mockRestore();
      log.mockRestore();
    }
  });
});
